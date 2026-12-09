#include "PrimordiaWorldTickSubsystem.h"

#include "PrimordiaBoltBridgeSubsystem.h"
#include "Animation/AnimInstance.h"
#include "Animation/AnimationAsset.h"
#include "Components/ActorComponent.h"
#include "Components/DirectionalLightComponent.h"
#include "Components/ExponentialHeightFogComponent.h"
#include "Components/PointLightComponent.h"
#include "Components/SkeletalMeshComponent.h"
#include "Engine/DirectionalLight.h"
#include "Engine/ExponentialHeightFog.h"
#include "Engine/World.h"
#include "EngineUtils.h"
#include "GameFramework/Actor.h"
#include "Json.h"
#include "UObject/UnrealType.h"

DEFINE_LOG_CATEGORY_STATIC(LogWorldTick, Log, All);

namespace
{
	const FName TagLantern(TEXT("PrimordiaLantern"));
	const FName TagDragon(TEXT("PrimordiaDragon"));
	const FName TagEmbers(TEXT("PrimordiaEmbers"));
	const FName TagSun(TEXT("PrimordiaSun"));
	const FName TagFog(TEXT("PrimordiaFog"));

	FVector WorldToUe(double X, double Z, double Y)
	{
		// Simulation metres -> Unreal centimetres; simulation z is ground-plane depth.
		return FVector(X * 100.0, Z * 100.0, Y * 100.0);
	}

	bool SetAnimBool(UAnimInstance* Anim, FName Name, bool bValue)
	{
		if (!Anim)
		{
			return false;
		}
		if (FBoolProperty* Prop = FindFProperty<FBoolProperty>(Anim->GetClass(), Name))
		{
			Prop->SetPropertyValue_InContainer(Anim, bValue);
			return true;
		}
		return false;
	}
}

void UPrimordiaWorldTickSubsystem::Initialize(FSubsystemCollectionBase& Collection)
{
	Super::Initialize(Collection);
	if (UPrimordiaBoltBridgeSubsystem* Bolt = UPrimordiaBoltBridgeSubsystem::Get())
	{
		EventHandle = Bolt->OnEventNative.AddUObject(this, &UPrimordiaWorldTickSubsystem::HandleBoltEvent);
		UE_LOG(LogWorldTick, Log, TEXT("WorldTick listening for world.mutation events"));
	}
	else
	{
		UE_LOG(LogWorldTick, Warning, TEXT("Bolt bridge subsystem unavailable; WorldTick cannot hear mutations"));
	}
}

void UPrimordiaWorldTickSubsystem::Deinitialize()
{
	if (UPrimordiaBoltBridgeSubsystem* Bolt = UPrimordiaBoltBridgeSubsystem::Get())
	{
		Bolt->OnEventNative.Remove(EventHandle);
	}
	Super::Deinitialize();
}

void UPrimordiaWorldTickSubsystem::HandleBoltEvent(const FBoltEvent& Event)
{
	if (Event.Type != TEXT("world.mutation"))
	{
		return;
	}
	TSharedPtr<FJsonObject> Root;
	const TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(Event.Json);
	if (!FJsonSerializer::Deserialize(Reader, Root) || !Root.IsValid())
	{
		ReportUnapplied(TEXT("world.mutation"), TEXT("event JSON did not parse"));
		return;
	}
	const TSharedPtr<FJsonObject>* Mutation = nullptr;
	if (!Root->TryGetObjectField(TEXT("mutation"), Mutation) || !Mutation)
	{
		ReportUnapplied(TEXT("world.mutation"), TEXT("event carries no mutation object"));
		return;
	}
	FString MutationJson;
	const TSharedRef<TJsonWriter<>> Writer = TJsonWriterFactory<>::Create(&MutationJson);
	FJsonSerializer::Serialize(Mutation->ToSharedRef(), Writer);
	const FString Hash = Root->GetStringField(TEXT("hash"));
	const int32 Tick = static_cast<int32>(Root->GetNumberField(TEXT("tick")));
	ApplyMutationJson(MutationJson, Hash, Tick);
}

bool UPrimordiaWorldTickSubsystem::ApplyMutationJson(const FString& MutationJson, const FString& WorldHash, int32 Tick)
{
	TSharedPtr<FJsonObject> Mutation;
	const TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(MutationJson);
	if (!FJsonSerializer::Deserialize(Reader, Mutation) || !Mutation.IsValid())
	{
		ReportUnapplied(TEXT("unknown"), TEXT("mutation JSON did not parse"));
		return false;
	}
	const FString Kind = Mutation->GetStringField(TEXT("kind"));
	const FString Key = Mutation->GetStringField(TEXT("idempotencyKey"));
	if (!Key.IsEmpty() && AppliedKeys.Contains(Key))
	{
		UE_LOG(LogWorldTick, Verbose, TEXT("duplicate mutation %s skipped"), *Key);
		return true;
	}
	const TSharedPtr<FJsonObject>* PayloadPtr = nullptr;
	const TSharedPtr<FJsonObject> Payload = Mutation->TryGetObjectField(TEXT("payload"), PayloadPtr) && PayloadPtr
		? *PayloadPtr
		: MakeShared<FJsonObject>();

	bool bApplied = false;
	if (Kind == TEXT("world.light_lantern"))
	{
		bApplied = ApplyLightLantern();
	}
	else if (Kind == TEXT("world.set_light"))
	{
		bApplied = ApplySetLight(Payload->GetNumberField(TEXT("light")));
	}
	else if (Kind == TEXT("world.set_storm"))
	{
		bApplied = ApplySetStorm(Payload->GetNumberField(TEXT("storm")));
	}
	else if (Kind == TEXT("world.wake_entity"))
	{
		bApplied = ApplyWakeEntity(Payload->GetStringField(TEXT("entity")));
	}
	else if (Kind == TEXT("world.move_entity"))
	{
		const TSharedPtr<FJsonObject>* To = nullptr;
		if (Payload->TryGetObjectField(TEXT("to"), To) && To)
		{
			bApplied = ApplyMoveEntity(
				Payload->GetStringField(TEXT("entity")),
				(*To)->GetNumberField(TEXT("x")),
				(*To)->GetNumberField(TEXT("z")),
				(*To)->GetNumberField(TEXT("y")));
		}
		else
		{
			ReportUnapplied(Kind, TEXT("move mutation carries no target"));
		}
	}
	else
	{
		ReportUnapplied(Kind, TEXT("no visual mapping for this mutation kind"));
	}

	if (bApplied)
	{
		if (!Key.IsEmpty())
		{
			AppliedKeys.Add(Key);
		}
		LastAppliedHash = WorldHash;
		LastAppliedTick = Tick;
		UE_LOG(LogWorldTick, Log, TEXT("applied %s (tick %d, hash %s)"), *Kind, Tick, *WorldHash.Left(12));
		OnWorldMutationApplied.Broadcast(Kind, WorldHash);
	}
	return bApplied;
}

AActor* UPrimordiaWorldTickSubsystem::FindTaggedActor(FName Tag) const
{
	UWorld* World = GetWorld();
	if (!World)
	{
		return nullptr;
	}
	for (TActorIterator<AActor> It(World); It; ++It)
	{
		if (It->ActorHasTag(Tag))
		{
			return *It;
		}
	}
	return nullptr;
}

bool UPrimordiaWorldTickSubsystem::ApplyLightLantern()
{
	AActor* Lantern = FindTaggedActor(TagLantern);
	if (!Lantern)
	{
		ReportUnapplied(TEXT("world.light_lantern"), TEXT("no actor tagged PrimordiaLantern in the level"));
		return false;
	}
	if (UPointLightComponent* Light = Lantern->FindComponentByClass<UPointLightComponent>())
	{
		Light->SetIntensity(LanternIntensity);
		Light->SetVisibility(true);
		return true;
	}
	ReportUnapplied(TEXT("world.light_lantern"), TEXT("PrimordiaLantern actor has no PointLightComponent"));
	return false;
}

bool UPrimordiaWorldTickSubsystem::ApplySetLight(double Light)
{
	AActor* Sun = FindTaggedActor(TagSun);
	if (!Sun)
	{
		ReportUnapplied(TEXT("world.set_light"), TEXT("no actor tagged PrimordiaSun in the level"));
		return false;
	}
	if (UDirectionalLightComponent* Dir = Sun->FindComponentByClass<UDirectionalLightComponent>())
	{
		Dir->SetIntensity(static_cast<float>(Light) * MaxSunIntensity);
		return true;
	}
	ReportUnapplied(TEXT("world.set_light"), TEXT("PrimordiaSun actor has no DirectionalLightComponent"));
	return false;
}

bool UPrimordiaWorldTickSubsystem::ApplySetStorm(double Storm)
{
	AActor* Fog = FindTaggedActor(TagFog);
	if (!Fog)
	{
		ReportUnapplied(TEXT("world.set_storm"), TEXT("no actor tagged PrimordiaFog in the level"));
		return false;
	}
	if (UExponentialHeightFogComponent* FogComp = Fog->FindComponentByClass<UExponentialHeightFogComponent>())
	{
		FogComp->SetFogDensity(static_cast<float>(Storm) * MaxFogDensity);
		return true;
	}
	ReportUnapplied(TEXT("world.set_storm"), TEXT("PrimordiaFog actor has no ExponentialHeightFogComponent"));
	return false;
}

bool UPrimordiaWorldTickSubsystem::ApplyWakeEntity(const FString& Entity)
{
	AActor* Creature = FindTaggedActor(TagDragon);
	if (!Creature)
	{
		ReportUnapplied(TEXT("world.wake_entity"), FString::Printf(TEXT("no actor tagged PrimordiaDragon for entity '%s'"), *Entity));
		return false;
	}
	bool bWoke = false;
	if (USkeletalMeshComponent* Mesh = Creature->FindComponentByClass<USkeletalMeshComponent>())
	{
		if (WakeAnimation)
		{
			Mesh->PlayAnimation(WakeAnimation, false);
			bWoke = true;
		}
		if (SetAnimBool(Mesh->GetAnimInstance(), TEXT("bAwake"), true))
		{
			bWoke = true;
		}
	}
	// Embers: any component tagged PrimordiaEmbers (Niagara or otherwise)
	// activates through the base UActorComponent API — no Niagara module
	// dependency needed for the wake to be visible.
	for (UActorComponent* Comp : Creature->GetComponents())
	{
		if (Comp && Comp->ComponentHasTag(TagEmbers))
		{
			if (USceneComponent* Scene = Cast<USceneComponent>(Comp))
			{
				Scene->SetVisibility(true, true);
			}
			Comp->Activate(true);
			bWoke = true;
		}
	}
	if (!bWoke)
	{
		ReportUnapplied(TEXT("world.wake_entity"),
			TEXT("PrimordiaDragon has no WakeAnimation, no AnimBP bAwake, and no PrimordiaEmbers component — nothing visible to wake"));
		return false;
	}
	return true;
}

bool UPrimordiaWorldTickSubsystem::ApplyMoveEntity(const FString& Entity, double X, double Z, double Y)
{
	AActor* Creature = FindTaggedActor(TagDragon);
	if (!Creature)
	{
		ReportUnapplied(TEXT("world.move_entity"), FString::Printf(TEXT("no actor tagged PrimordiaDragon for entity '%s'"), *Entity));
		return false;
	}
	Creature->SetActorLocation(WorldToUe(X, Z, Y), false, nullptr, ETeleportType::TeleportPhysics);
	return true;
}

void UPrimordiaWorldTickSubsystem::ReportUnapplied(const FString& Kind, const FString& Reason)
{
	UE_LOG(LogWorldTick, Error, TEXT("mutation %s NOT applied: %s"), *Kind, *Reason);
	OnWorldMutationUnapplied.Broadcast(Kind, Reason);
}
