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
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonWriter.h"
#include "Policies/CondensedJsonPrintPolicy.h"
#include "WebSocketsModule.h"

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
		Wander->WalkAnim = Kit->Walk;
		Wander->IdleAnim = Kit->Idle;
		Wander->WalkSpeed = FMath::Max(Speed, 50.f);
		Wander->bFloats = Payload->GetStringField(TEXT("type")) == TEXT("duck");
		Wander->SnapToGround();
		Entities.Add(Id, Actor);
	}
	Actor->SetActorHiddenInGame(Payload->HasField(TEXT("indoors")) && Payload->GetBoolField(TEXT("indoors")));
	Actor->Wander->DriveTo(Target, Speed);
}

void UPrimordiaAtlasLiveSubsystem::ApplyClock(const TSharedPtr<FJsonObject>& Payload)
{
	ClockText = Payload->GetStringField(TEXT("clock"));
	if (AActor* SunActor = Sun.Get())
	{
		SunActor->SetActorRotation(SunAt(static_cast<float>(Payload->GetNumberField(TEXT("hour")))));
	}
}
