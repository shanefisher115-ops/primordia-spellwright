#include "Life/PrimordiaAtlasLiveSubsystem.h"

#include "Animation/AnimationAsset.h"
#include "Animation/SkeletalMeshActor.h"
#include "Components/SkeletalMeshComponent.h"
#include "Dom/JsonObject.h"
#include "Engine/Engine.h"
#include "Engine/SkeletalMesh.h"
#include "Engine/World.h"
#include "GameFramework/Pawn.h"
#include "Kismet/GameplayStatics.h"
#include "EngineUtils.h"
#include "HAL/IConsoleManager.h"
#include "IWebSocket.h"
#include "LevelSequenceActor.h"
#include "LevelSequencePlayer.h"
#include "Life/PrimordiaCreatureActor.h"
#include "Life/PrimordiaWanderComponent.h"
#include "Materials/MaterialInterface.h"
#include "Async/Async.h"
#include "Camera/PlayerCameraManager.h"
#include "GameFramework/PlayerController.h"
#include "Misc/FileHelper.h"
#include "ProceduralMeshComponent.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonWriter.h"
#include "Policies/CondensedJsonPrintPolicy.h"
#include "WebSocketsModule.h"
#if WITH_EDITOR
#include "Editor.h"
#include "LevelEditorViewport.h"
#endif

DEFINE_LOG_CATEGORY_STATIC(LogAtlasLive, Log, All);

static TAutoConsoleVariable<FString> CVarAtlasLiveUrl(TEXT("atlas.LiveUrl"), TEXT("ws://127.0.0.1:7781"),
	TEXT("Where Atlas Earth's living stream is (studio-wt living-hour/stream.mjs)."));
static FAutoConsoleCommandWithWorldAndArgs CmdAtlasAct(TEXT("atlas.Act"),
	TEXT("Do something in Atlas Earth: atlas.Act <kill|drive_off|give> <target> [food]. Target: an entity id, a house key, or nearest:<type>."),
	FConsoleCommandWithWorldAndArgsDelegate::CreateLambda([](const TArray<FString>& Args, UWorld* World)
	{
		UPrimordiaAtlasLiveSubsystem* Live = World ? World->GetSubsystem<UPrimordiaAtlasLiveSubsystem>() : nullptr;
		if (!Live || Args.Num() < 2)
		{
			UE_LOG(LogTemp, Warning, TEXT("atlas.Act <action> <target> [food], while Atlas is live in Play"));
			return;
		}
		Live->Act(Args[0], Args[1], Args.Num() > 2 ? FCString::Atoi(*Args[2]) : 0);
	}));

static TAutoConsoleVariable<float> CVarAtlasGrowthRadius(TEXT("atlas.GrowthRadius"), 700.f,
	TEXT("Metres from the viewer within which the world's growth tiles are loaded (they unload 150 m further out)."));

static TAutoConsoleVariable<int32> CVarAtlasLive(TEXT("atlas.Live"), 1,
	TEXT("1: in an Atlas Earth map, connect to the living stream and show it. 0: play the map as built."));

namespace
{
	const TCHAR* CreaturesRoot = TEXT("/PrimordiaOSRealmBridge/AtlasEarth/Creatures");
	const TCHAR* CreatureLook = TEXT("/PrimordiaOSRealmBridge/AtlasEarth/MI_AtlasVertex_creature.MI_AtlasVertex_creature");
	const FName BakedTag(TEXT("AtlasBaked"));
	const FName TerrainTag(TEXT("AtlasTerrain"));
	const FName SunTag(TEXT("AtlasSun"));

	// The sun by hour, as the day sequence keys it (build_atlas_earth.py sun_angles): up in the east at 5,
	// highest at 13, down in the west at 21.
	FRotator SunAt(float Hour)
	{
		constexpr float Rise = 5.f, Set = 21.f;
		const float Span = Set - Rise;
		const float Elevation = FMath::Sin(PI * (Hour - Rise) / Span);
		return FRotator(-FMath::Max(Elevation, -0.3f) * 55.f, -100.f + (Hour - Rise) / Span * 160.f, 0.f);
	}

	bool Vec2(const TSharedPtr<FJsonObject>& J, const TCHAR* Field, FVector2D& Out)
	{
		const TArray<TSharedPtr<FJsonValue>>* Array = nullptr;
		if (!J->TryGetArrayField(Field, Array) || Array->Num() < 2)
		{
			return false;
		}
		Out = FVector2D((*Array)[0]->AsNumber(), (*Array)[1]->AsNumber());
		return true;
	}
}

bool UPrimordiaAtlasLiveSubsystem::ShouldCreateSubsystem(UObject* Outer) const
{
	const UWorld* World = Cast<UWorld>(Outer);
	return World && (World->WorldType == EWorldType::Game || World->WorldType == EWorldType::PIE);
}

void UPrimordiaAtlasLiveSubsystem::OnWorldBeginPlay(UWorld& InWorld)
{
	Super::OnWorldBeginPlay(InWorld);
	for (TActorIterator<AActor> It(&InWorld); It; ++It)
	{
		if (It->ActorHasTag(TerrainTag))
		{
			Terrain = *It;
		}
		if (It->ActorHasTag(SunTag))
		{
			Sun = *It;
		}
	}
	bAtlasMap = Terrain.IsValid();
	if (bAtlasMap && CVarAtlasLive.GetValueOnGameThread() != 0)
	{
		Connect();
	}
}

void UPrimordiaAtlasLiveSubsystem::Deinitialize()
{
	if (Socket.IsValid())
	{
		Socket->OnMessage().Clear();
		Socket->Close();
		Socket.Reset();
	}
	Super::Deinitialize();
}

TStatId UPrimordiaAtlasLiveSubsystem::GetStatId() const
{
	RETURN_QUICK_DECLARE_CYCLE_STAT(UPrimordiaAtlasLiveSubsystem, STATGROUP_Tickables);
}

void UPrimordiaAtlasLiveSubsystem::Connect()
{
	NextDial = FPlatformTime::Seconds() + 3.0;
	if (!FModuleManager::Get().IsModuleLoaded(TEXT("WebSockets")))
	{
		FModuleManager::Get().LoadModule(TEXT("WebSockets"));
	}
	const FString Url = CVarAtlasLiveUrl.GetValueOnGameThread();
	Socket = FWebSocketsModule::Get().CreateWebSocket(Url, TEXT(""));
	Socket->OnConnected().AddWeakLambda(this, [this, Url]()
	{
		UE_LOG(LogAtlasLive, Log, TEXT("Atlas Earth living stream connected: %s"), *Url);
		Socket->Send(TEXT("{\"type\":\"hello\",\"client\":\"UnrealEngine\",\"version\":\"1.0.0\"}"));
	});
	Socket->OnMessage().AddWeakLambda(this, [this](const FString& Text)
	{
		FScopeLock Lock(&InboxLock);
		Inbox.Add(Text);
	});
	Socket->OnConnectionError().AddWeakLambda(this, [this](const FString&) { NextDial = FPlatformTime::Seconds() + 3.0; });
	Socket->OnClosed().AddWeakLambda(this, [this](int32, const FString&, bool) { NextDial = FPlatformTime::Seconds() + 3.0; });
	Socket->Connect();
}

void UPrimordiaAtlasLiveSubsystem::Tick(float DeltaTime)
{
	if (!bAtlasMap)
	{
		return;
	}
	if (Socket.IsValid() && !Socket->IsConnected() && FPlatformTime::Seconds() > NextDial && CVarAtlasLive.GetValueOnGameThread() != 0)
	{
		Socket->OnMessage().Clear();
		Socket.Reset();
		Connect();  // the stream is not running (yet): keep dialling, quietly
	}
	TArray<FString> Batch;
	{
		FScopeLock Lock(&InboxLock);
		Batch = MoveTemp(Inbox);
		Inbox.Reset();
	}
	for (const FString& Text : Batch)
	{
		Handle(Text);
	}
	StreamGrowth();
	if (FPlatformTime::Seconds() >= NextGround)
	{
		NextGround = FPlatformTime::Seconds() + 0.5;
		RegroundEntities();
	}
	// Where the viewer is, once a second, in Atlas's metres: the stream lives the towns near it in full.
	FVector Viewer;
	if (Socket.IsValid() && Socket->IsConnected() && FPlatformTime::Seconds() >= NextView && ViewerLocation(Viewer))
	{
		NextView = FPlatformTime::Seconds() + 1.0;
		Socket->Send(FString::Printf(TEXT("{\"type\":\"view\",\"position\":[%.1f,%.1f]}"), Viewer.X / 100.0, Viewer.Y / 100.0));
	}
}

void UPrimordiaAtlasLiveSubsystem::Handle(const FString& Text)
{
	TSharedPtr<FJsonObject> Root;
	if (!FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Root) || !Root.IsValid() || Root->GetIntegerField(TEXT("prs")) != 1)
	{
		return;
	}
	const FString Type = Root->GetStringField(TEXT("type"));
	const FString Id = Root->GetStringField(TEXT("id"));
	const bool bRetire = Root->GetStringField(TEXT("op")) == TEXT("retire");
	const TSharedPtr<FJsonObject>* PayloadPtr = nullptr;
	const TSharedPtr<FJsonObject> Payload = Root->TryGetObjectField(TEXT("payload"), PayloadPtr) ? *PayloadPtr : MakeShared<FJsonObject>();
	if (Type == TEXT("atlas_entity"))
	{
		GoLive();
		ApplyEntity(Id, Payload, bRetire);
	}
	else if (Type == TEXT("atlas_world"))
	{
		GoLive();
		ApplyClock(Payload);
	}
	else if (Type == TEXT("atlas_growth"))
	{
		ApplyGrowth(Payload);
	}
	else if (Type == TEXT("ack"))
	{
		// Atlas's answer to something the player did.
		const bool bOk = Payload->HasField(TEXT("ok")) && Payload->GetBoolField(TEXT("ok"));
		const FString Said = bOk ? Payload->GetStringField(TEXT("text")) : FString::Printf(TEXT("Atlas refused: %s"), *Payload->GetStringField(TEXT("error")));
		UE_LOG(LogAtlasLive, Log, TEXT("%s"), *Said);
		if (GEngine && !Said.IsEmpty())
		{
			GEngine->AddOnScreenDebugMessage(-1, 8.f, bOk ? FColor(140, 220, 255) : FColor(255, 110, 110), Said);
		}
	}
	else if (Type == TEXT("atlas_event"))
	{
		const FString Kind = Payload->GetStringField(TEXT("kind"));
		const FString Said = Payload->GetStringField(TEXT("text"));
		const FString Weight = Payload->HasField(TEXT("significance")) ? Payload->GetStringField(TEXT("significance")) : FString();
		UE_LOG(LogAtlasLive, Log, TEXT("[%s] %s"), *Payload->GetStringField(TEXT("clock")), *Said);
		if (GEngine && Weight == TEXT("legendary"))
		{
			GEngine->AddOnScreenDebugMessage(-1, 20.f, FColor(255, 215, 90), Said, true, FVector2D(1.6f, 1.6f));  // remembered for ever
		}
		else if (GEngine)
		{
			const FColor Colour = Kind == TEXT("wolf_attack") ? FColor(255, 120, 90) : Kind == TEXT("argued") ? FColor(255, 200, 120)
				: Kind == TEXT("hunt") || Kind == TEXT("drove_off") ? FColor(170, 230, 140) : FColor(230, 230, 230);
			GEngine->AddOnScreenDebugMessage(-1, 10.f, Colour, Said);
		}
		OnAtlasEvent.Broadcast(Kind, Said);
	}
}

// The first word from Atlas: the map's own recorded life steps aside.
void UPrimordiaAtlasLiveSubsystem::GoLive()
{
	if (bLive)
	{
		return;
	}
	bLive = true;
	Look = LoadObject<UMaterialInterface>(nullptr, CreatureLook);
	for (TActorIterator<AActor> It(GetWorld()); It; ++It)
	{
		if (It->ActorHasTag(BakedTag))
		{
			It->SetActorHiddenInGame(true);
			It->SetActorTickEnabled(false);
			for (UActorComponent* Component : It->GetComponents())
			{
				Component->SetComponentTickEnabled(false);
			}
		}
		if (ALevelSequenceActor* Sequence = Cast<ALevelSequenceActor>(*It))
		{
			if (ULevelSequencePlayer* Player = Sequence->GetSequencePlayer())
			{
				Player->Stop();
			}
		}
	}
	UE_LOG(LogAtlasLive, Log, TEXT("Atlas Earth is live: showing the Living Hour"));
}

bool UPrimordiaAtlasLiveSubsystem::Act(const FString& Action, const FString& Target, int32 Food)
{
	if (!Socket.IsValid() || !Socket->IsConnected())
	{
		UE_LOG(LogAtlasLive, Warning, TEXT("Atlas is not connected; nothing was done"));
		return false;
	}
	TSharedRef<FJsonObject> Args = MakeShared<FJsonObject>();
	Args->SetStringField(TEXT("actor"), PlayerId);
	Args->SetStringField(TEXT("name"), PlayerName);
	Args->SetStringField(TEXT("action"), Action);
	Args->SetStringField(TEXT("target"), Target);
	if (Food > 0)
	{
		Args->SetNumberField(TEXT("food"), Food);
	}
	// Where the player stands, in Atlas's metres, so "nearest" means nearest to them.
	if (const APawn* Pawn = UGameplayStatics::GetPlayerPawn(GetWorld(), 0))
	{
		const FVector At = Pawn->GetActorLocation() / 100.0;
		Args->SetArrayField(TEXT("position"), { MakeShared<FJsonValueNumber>(At.X), MakeShared<FJsonValueNumber>(At.Y) });
	}
	TSharedRef<FJsonObject> Message = MakeShared<FJsonObject>();
	Message->SetStringField(TEXT("type"), TEXT("command"));
	Message->SetStringField(TEXT("name"), TEXT("act"));
	Message->SetObjectField(TEXT("args"), Args);
	FString Text;
	FJsonSerializer::Serialize(Message, TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Text));
	Socket->Send(Text);
	return true;
}

bool UPrimordiaAtlasLiveSubsystem::ActOn(const FString& Action, AActor* Target)
{
	const FString Id = EntityIdOf(Target);
	return !Id.IsEmpty() && Act(Action, Id);
}

FString UPrimordiaAtlasLiveSubsystem::EntityIdOf(const AActor* Actor) const
{
	for (const TPair<FString, TWeakObjectPtr<APrimordiaCreatureActor>>& Entry : Entities)
	{
		if (Entry.Value.Get() == Actor)
		{
			return Entry.Key;
		}
	}
	return FString();
}

const UPrimordiaAtlasLiveSubsystem::FKit* UPrimordiaAtlasLiveSubsystem::KitFor(const FString& Forge)
{
	if (const FKit* Known = Kits.Find(Forge))
	{
		return Known->Mesh ? Known : nullptr;
	}
	FKit Kit;
	const FString Folder = FString::Printf(TEXT("%s/%s"), CreaturesRoot, *Forge);
	Kit.Mesh = LoadObject<USkeletalMesh>(nullptr, *FString::Printf(TEXT("%s/SK_%s.SK_%s"), *Folder, *Forge, *Forge));
	Kit.Walk = LoadObject<UAnimationAsset>(nullptr, *FString::Printf(TEXT("%s/walk.walk"), *Folder));
	Kit.Idle = LoadObject<UAnimationAsset>(nullptr, *FString::Printf(TEXT("%s/idle.idle"), *Folder));
	if (!Kit.Mesh)
	{
		UE_LOG(LogAtlasLive, Warning, TEXT("No Creature Forge kit for '%s' in %s (rebuild the map with build_atlas_earth.py)"), *Forge, *Folder);
	}
	return Kits.Add(Forge, Kit).Mesh ? &Kits[Forge] : nullptr;
}

void UPrimordiaAtlasLiveSubsystem::ApplyEntity(const FString& Id, const TSharedPtr<FJsonObject>& Payload, bool bRetire)
{
	TWeakObjectPtr<APrimordiaCreatureActor>* Found = Entities.Find(Id);
	APrimordiaCreatureActor* Actor = Found ? Found->Get() : nullptr;
	if (bRetire)
	{
		if (Actor)
		{
			Actor->Destroy();
		}
		Entities.Remove(Id);
		Indoors.Remove(Id);
		return;
	}
	FVector2D Where;
	if (!Vec2(Payload, TEXT("position"), Where))
	{
		return;
	}
	const FVector Target(Where.X * 100.0, Where.Y * 100.0, Actor ? Actor->GetActorLocation().Z : 0.0);
	const float Speed = static_cast<float>(Payload->GetNumberField(TEXT("speed"))) * 100.f;
	if (!Actor)
	{
		const FKit* Kit = KitFor(Payload->GetStringField(TEXT("forge")));
		if (!Kit)
		{
			return;
		}
		FActorSpawnParameters Params;
		Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
		Actor = GetWorld()->SpawnActor<APrimordiaCreatureActor>(Target + FVector(0, 0, 5000.0), FRotator(0.f, FMath::FRandRange(-180.f, 180.f), 0.f), Params);
		if (!Actor)
		{
			return;
		}
		USkeletalMeshComponent* Skel = Actor->GetSkeletalMeshComponent();
		Skel->SetSkeletalMeshAsset(Kit->Mesh);
		for (int32 Slot = 0; Look && Slot < Skel->GetNumMaterials(); ++Slot)
		{
			Skel->SetMaterial(Slot, Look);
		}
		UPrimordiaWanderComponent* Wander = Actor->Wander;
		Wander->Ground = Terrain.Get();
		Wander->ExtraGrounds = GrowthGrounds;
		Wander->WalkAnim = Kit->Walk;
		Wander->IdleAnim = Kit->Idle;
		Wander->WalkSpeed = FMath::Max(Speed, 50.f);
		Wander->bFloats = Payload->GetStringField(TEXT("type")) == TEXT("duck");
		Wander->SnapToGround();
		Entities.Add(Id, Actor);
	}
	const bool bIndoors = Payload->HasField(TEXT("indoors")) && Payload->GetBoolField(TEXT("indoors"));
	if (bIndoors) Indoors.Add(Id); else Indoors.Remove(Id);
	Actor->Wander->DriveTo(Target, Speed);
	// Shown only once it stands on something: with no ground under it yet (its land not streamed in, or beyond the
	// map) it would hang in the air where it was spawned.
	Actor->SetActorHiddenInGame(bIndoors || !Actor->Wander->IsGrounded());
}

namespace
{
	// An .atlasmesh file (atlas_earth_growth.py): "ATM1", uint32 vertices, uint32 indices, float32 positions (cm),
	// float32 normals, uint8 linear RGBA colours, uint32 indices. False if it is not one, or is cut short.
	bool ReadAtlasMesh(const FString& File, TArray<FVector>& Positions, TArray<FVector>& Normals, TArray<FColor>& Colors, TArray<int32>& Indices)
	{
		TArray<uint8> Bytes;
		if (!File.EndsWith(TEXT(".atlasmesh")) || !FFileHelper::LoadFileToArray(Bytes, *File) || Bytes.Num() < 12
			|| FMemory::Memcmp(Bytes.GetData(), "ATM1", 4) != 0)
		{
			return false;
		}
		uint32 NumVerts = 0, NumIndices = 0;
		FMemory::Memcpy(&NumVerts, Bytes.GetData() + 4, 4);
		FMemory::Memcpy(&NumIndices, Bytes.GetData() + 8, 4);
		const uint64 Expected = 12ull + uint64(NumVerts) * (12 + 12 + 4) + uint64(NumIndices) * 4;
		if (NumIndices % 3 != 0 || Expected != uint64(Bytes.Num()) || NumVerts > 8'000'000)
		{
			return false;
		}
		const uint8* At = Bytes.GetData() + 12;
		const float* Pos = reinterpret_cast<const float*>(At);
		const float* Nrm = Pos + NumVerts * 3;
		const uint8* Col = reinterpret_cast<const uint8*>(Nrm + NumVerts * 3);
		const uint32* Idx = reinterpret_cast<const uint32*>(Col + NumVerts * 4);
		Positions.SetNumUninitialized(NumVerts);
		Normals.SetNumUninitialized(NumVerts);
		Colors.SetNumUninitialized(NumVerts);
		for (uint32 V = 0; V < NumVerts; ++V)
		{
			Positions[V] = FVector(Pos[3 * V], Pos[3 * V + 1], Pos[3 * V + 2]);
			Normals[V] = FVector(Nrm[3 * V], Nrm[3 * V + 1], Nrm[3 * V + 2]);
			Colors[V] = FColor(Col[4 * V], Col[4 * V + 1], Col[4 * V + 2], Col[4 * V + 3]);
		}
		Indices.SetNumUninitialized(NumIndices);
		for (uint32 I = 0; I < NumIndices; ++I)
		{
			if (Idx[I] >= NumVerts)
			{
				return false;
			}
			Indices[I] = static_cast<int32>(Idx[I]);
		}
		return true;
	}
}

int32 UPrimordiaAtlasLiveSubsystem::NumGrowthPartsLoaded() const
{
	int32 Loaded = 0;
	for (const TPair<FString, FGrowthTile>& Entry : Tiles)
	{
		Loaded += Entry.Value.Actor.IsValid() ? 1 : 0;
	}
	return Loaded;
}

// What the world built since the map was: the new set of tile parts. Parts whose key is unchanged stay as they are
// (loaded or not); the rest go, and StreamGrowth loads the new ones that are near.
void UPrimordiaAtlasLiveSubsystem::ApplyGrowth(const TSharedPtr<FJsonObject>& Payload)
{
	const FString Key = Payload->GetStringField(TEXT("key"));
	if (Key == GrowthKey)
	{
		return;
	}
	GrowthKey = Key;
	TMap<FString, FGrowthTile> Next;
	const TArray<TSharedPtr<FJsonValue>>* Parts = nullptr;
	if (Payload->TryGetArrayField(TEXT("parts"), Parts))
	{
		for (const TSharedPtr<FJsonValue>& Value : *Parts)
		{
			const TSharedPtr<FJsonObject> Part = Value->AsObject();
			const TArray<TSharedPtr<FJsonValue>>* Region = nullptr;
			if (!Part.IsValid() || !Part->TryGetArrayField(TEXT("region"), Region) || Region->Num() != 4)
			{
				continue;
			}
			const FString PartKey = Part->HasField(TEXT("key")) ? Part->GetStringField(TEXT("key")) : Part->GetStringField(TEXT("file"));
			if (FGrowthTile* Kept = Tiles.Find(PartKey))
			{
				Next.Add(PartKey, MoveTemp(*Kept));
				Tiles.Remove(PartKey);
				continue;
			}
			FGrowthTile Tile;
			Tile.Name = Part->GetStringField(TEXT("name"));
			Tile.File = Part->GetStringField(TEXT("file"));
			Tile.Look = Part->GetStringField(TEXT("look"));
			Tile.bCollide = Part->HasField(TEXT("collide")) && Part->GetBoolField(TEXT("collide"));
			Tile.Bounds = FBox2D(FVector2D((*Region)[0]->AsNumber(), (*Region)[1]->AsNumber()) * 100.0,
				FVector2D((*Region)[2]->AsNumber(), (*Region)[3]->AsNumber()) * 100.0);
			Next.Add(PartKey, MoveTemp(Tile));
		}
	}
	for (TPair<FString, FGrowthTile>& Gone : Tiles)
	{
		if (AActor* Actor = Gone.Value.Actor.Get())
		{
			Actor->Destroy();
		}
	}
	Tiles = MoveTemp(Next);
	RefreshGrounds();
	NextStream = 0.0;
	const TArray<TSharedPtr<FJsonValue>>* Towns = nullptr;
	GrownTowns = Payload->TryGetArrayField(TEXT("towns"), Towns) ? Towns->Num() : 0;
	const int32 Buildings = Payload->HasField(TEXT("buildings")) ? static_cast<int32>(Payload->GetNumberField(TEXT("buildings"))) : 0;
	UE_LOG(LogAtlasLive, Log, TEXT("Atlas growth %s: %d tile parts, %d new town(s), %d new building(s)"), *Key, Tiles.Num(), GrownTowns, Buildings);
	if (Tiles.Num() && GEngine)
	{
		GEngine->AddOnScreenDebugMessage(-1, 12.f, FColor(150, 230, 170),
			FString::Printf(TEXT("The world has grown: %d new town(s), %d new building(s) since this map was built."), GrownTowns, Buildings));
	}
}

// Where the world is being watched from: the player's camera in Play, the editor viewport in Simulate.
bool UPrimordiaAtlasLiveSubsystem::ViewerLocation(FVector& Out) const
{
#if WITH_EDITOR
	// Simulate still has a player controller, but its camera is not the one being looked through.
	if (GEditor && GEditor->bIsSimulatingInEditor && GCurrentLevelEditingViewportClient)
	{
		Out = GCurrentLevelEditingViewportClient->GetViewLocation();
		return true;
	}
#endif
	if (const APlayerController* Player = GetWorld()->GetFirstPlayerController())
	{
		if (Player->PlayerCameraManager)
		{
			Out = Player->PlayerCameraManager->GetCameraLocation();
			return true;
		}
	}
#if WITH_EDITOR
	if (GCurrentLevelEditingViewportClient)
	{
		Out = GCurrentLevelEditingViewportClient->GetViewLocation();
		return true;
	}
#endif
	return false;
}

// Load the tile parts near the viewer (read on a worker thread, built one per tick), unload the far ones.
void UPrimordiaAtlasLiveSubsystem::StreamGrowth()
{
	{
		TSharedPtr<FReadTile, ESPMode::ThreadSafe> Ready;
		{
			FScopeLock Lock(&ReadLock);
			if (ReadTiles.Num())
			{
				Ready = ReadTiles[0];
				ReadTiles.RemoveAt(0);
			}
		}
		if (Ready.IsValid())
		{
			BuildTile(*Ready);
		}
	}
	const double Now = FPlatformTime::Seconds();
	if (Tiles.IsEmpty() || Now < NextStream)
	{
		return;
	}
	NextStream = Now + 0.25;
	FVector Viewer;
	if (!ViewerLocation(Viewer))
	{
		return;
	}
	const double Load = FMath::Max(CVarAtlasGrowthRadius.GetValueOnGameThread(), 50.f) * 100.0;
	const double Unload = Load + 15000.0;  // 150 m of slack, so tiles at the edge do not flicker in and out
	const FVector2D At(Viewer.X, Viewer.Y);
	int32 Reading = 0;
	for (const TPair<FString, FGrowthTile>& Entry : Tiles)
	{
		Reading += Entry.Value.bLoading ? 1 : 0;
	}
	bool bGroundsChanged = false;
	for (TPair<FString, FGrowthTile>& Entry : Tiles)
	{
		FGrowthTile& Tile = Entry.Value;
		const double Distance = FMath::Sqrt(Tile.Bounds.ComputeSquaredDistanceToPoint(At));
		if (AActor* Actor = Tile.Actor.Get())
		{
			if (Distance > Unload)
			{
				Actor->Destroy();
				Tile.Actor.Reset();
				bGroundsChanged |= Tile.bCollide;
				UE_LOG(LogAtlasLive, Log, TEXT("Atlas growth: unloaded %s at (%.0f, %.0f) m"), *Tile.Name, Tile.Bounds.Min.X / 100.0, Tile.Bounds.Min.Y / 100.0);
			}
		}
		else if (!Tile.bLoading && Distance < Load && Reading < 2)
		{
			Tile.bLoading = true;
			++Reading;
			TSharedPtr<FReadTile, ESPMode::ThreadSafe> Read = MakeShared<FReadTile, ESPMode::ThreadSafe>();
			Read->Key = Entry.Key;
			TWeakObjectPtr<UPrimordiaAtlasLiveSubsystem> Self(this);
			Async(EAsyncExecution::ThreadPool, [Self, Read, File = Tile.File]()
			{
				Read->bOk = ReadAtlasMesh(File, Read->Positions, Read->Normals, Read->Colors, Read->Indices);
				AsyncTask(ENamedThreads::GameThread, [Self, Read]()
				{
					if (UPrimordiaAtlasLiveSubsystem* Live = Self.Get())
					{
						FScopeLock Lock(&Live->ReadLock);
						Live->ReadTiles.Add(Read);
					}
				});
			});
		}
	}
	if (bGroundsChanged)
	{
		RefreshGrounds();
	}
}

void UPrimordiaAtlasLiveSubsystem::BuildTile(FReadTile& Read)
{
	FGrowthTile* Tile = Tiles.Find(Read.Key);
	if (!Tile)
	{
		return;  // replaced by a newer growth while it was being read
	}
	Tile->bLoading = false;
	if (!Read.bOk)
	{
		UE_LOG(LogAtlasLive, Warning, TEXT("Atlas growth: could not read %s"), *Tile->File);
		Tile->Bounds = FBox2D(FVector2D(1e12, 1e12), FVector2D(1e12, 1e12));  // never try it again
		return;
	}
	FActorSpawnParameters Params;
	Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
	AActor* Actor = GetWorld()->SpawnActor<AActor>(AActor::StaticClass(), FTransform::Identity, Params);
	if (!Actor)
	{
		return;
	}
	UProceduralMeshComponent* Mesh = NewObject<UProceduralMeshComponent>(Actor, *FString::Printf(TEXT("Growth_%s"), *Tile->Name));
	Mesh->bUseAsyncCooking = true;
	Actor->SetRootComponent(Mesh);
	Mesh->RegisterComponent();
	Mesh->CreateMeshSection(0, Read.Positions, Read.Indices, Read.Normals, {}, Read.Colors, {}, Tile->bCollide);
	Mesh->SetCollisionEnabled(Tile->bCollide ? ECollisionEnabled::QueryOnly : ECollisionEnabled::NoCollision);
	Mesh->SetCastShadow(Tile->Look != TEXT("water"));
	const FString LookPath = FString::Printf(TEXT("/PrimordiaOSRealmBridge/AtlasEarth/MI_AtlasVertex_%s.MI_AtlasVertex_%s"), *Tile->Look, *Tile->Look);
	if (UMaterialInterface* Material = LoadObject<UMaterialInterface>(nullptr, *LookPath))
	{
		Mesh->SetMaterial(0, Material);
	}
	Actor->Tags.Add(FName(TEXT("AtlasGrowth")));
#if WITH_EDITOR
	Actor->SetActorLabel(FString::Printf(TEXT("AtlasGrowth_%s_%s"), *Tile->Name, *Read.Key.Left(8)));
#endif
	Tile->Actor = Actor;
	UE_LOG(LogAtlasLive, Log, TEXT("Atlas growth: loaded %s at (%.0f, %.0f) m, %d vertices"), *Tile->Name,
		Tile->Bounds.Min.X / 100.0, Tile->Bounds.Min.Y / 100.0, Read.Positions.Num());
	if (Tile->bCollide)
	{
		RefreshGrounds();
	}
}

// Creatures still without ground look again (their land may have streamed in since), and appear once they find it.
void UPrimordiaAtlasLiveSubsystem::RegroundEntities()
{
	for (const TPair<FString, TWeakObjectPtr<APrimordiaCreatureActor>>& Entry : Entities)
	{
		APrimordiaCreatureActor* Actor = Entry.Value.Get();
		if (!Actor || Actor->Wander->IsGrounded())
		{
			continue;
		}
		Actor->Wander->SnapToGround();
		if (Actor->Wander->IsGrounded())
		{
			Actor->SetActorHiddenInGame(Indoors.Contains(Entry.Key));
		}
	}
}

// Creatures walk on whichever growth terrain is loaded.
void UPrimordiaAtlasLiveSubsystem::RefreshGrounds()
{
	GrowthGrounds.Reset();
	for (const TPair<FString, FGrowthTile>& Entry : Tiles)
	{
		if (Entry.Value.bCollide && Entry.Value.Actor.IsValid())
		{
			GrowthGrounds.Add(Entry.Value.Actor.Get());
		}
	}
	for (const TPair<FString, TWeakObjectPtr<APrimordiaCreatureActor>>& Entry : Entities)
	{
		if (APrimordiaCreatureActor* Actor = Entry.Value.Get())
		{
			Actor->Wander->ExtraGrounds = GrowthGrounds;
		}
	}
}

void UPrimordiaAtlasLiveSubsystem::ApplyClock(const TSharedPtr<FJsonObject>& Payload)
{
	ClockText = Payload->GetStringField(TEXT("clock"));
	if (AActor* SunActor = Sun.Get())
	{
		SunActor->SetActorRotation(SunAt(static_cast<float>(Payload->GetNumberField(TEXT("hour")))));
	}
}
