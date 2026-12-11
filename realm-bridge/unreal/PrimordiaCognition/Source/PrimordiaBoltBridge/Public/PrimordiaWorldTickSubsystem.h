#pragma once

#include "CoreMinimal.h"
#include "Subsystems/WorldSubsystem.h"
#include "BoltTypes.h"
#include "PrimordiaWorldTickSubsystem.generated.h"

DECLARE_DYNAMIC_MULTICAST_DELEGATE_TwoParams(FOnWorldMutationApplied, const FString&, Kind, const FString&, WorldHash);
DECLARE_DYNAMIC_MULTICAST_DELEGATE_TwoParams(FOnWorldMutationUnapplied, const FString&, Kind, const FString&, Reason);

/**
 * Living Tick v1 — the visible half.
 *
 * The governed world simulation lives in the Bolt pipeline (lib/living-tick.mjs):
 * kernels propose, Jules (Primordia's validator) disposes, committed mutations
 * broadcast as "world.mutation" events. This subsystem is the Unreal consumer:
 * it applies COMMITTED mutations only, to actors found by tag:
 *
 *   PrimordiaLantern  actor with a PointLightComponent (lit on world.light_lantern)
 *   PrimordiaDragon   creature actor (wakes on world.wake_entity; AnimBP bool
 *                     "bAwake" is set when present, WakeAnimation plays when set)
 *   PrimordiaEmbers   any component with this tag (activated on wake)
 *   PrimordiaSun      DirectionalLight actor (driven by world.set_light)
 *   PrimordiaFog      ExponentialHeightFog actor (driven by world.set_storm)
 *
 * Fail-closed, same as the simulation: a mutation whose actor is missing is
 * reported through OnWorldMutationUnapplied and logged — never faked.
 * Duplicate deliveries (same idempotencyKey) are applied once.
 *
 * World units are metres; Unreal units are centimetres (x100, world z -> UE y).
 */
UCLASS()
class PRIMORDIABOLTBRIDGE_API UPrimordiaWorldTickSubsystem : public UWorldSubsystem
{
	GENERATED_BODY()

public:
	virtual void Initialize(FSubsystemCollectionBase& Collection) override;
	virtual void Deinitialize() override;

	/** Optional wake animation played on the creature's skeletal mesh. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Primordia|WorldTick")
	TObjectPtr<class UAnimationAsset> WakeAnimation;

	/** Sun intensity at world light = 1.0. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Primordia|WorldTick")
	float MaxSunIntensity = 3.0f;

	/** Lantern point-light intensity when lit. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Primordia|WorldTick")
	float LanternIntensity = 800.0f;

	/** Fog density at storm = 1.0. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Primordia|WorldTick")
	float MaxFogDensity = 0.08f;

	/** Hash of the last world state applied here (empty until the first mutation). */
	UPROPERTY(BlueprintReadOnly, Category = "Primordia|WorldTick")
	FString LastAppliedHash;

	UPROPERTY(BlueprintReadOnly, Category = "Primordia|WorldTick")
	int32 LastAppliedTick = 0;

	UPROPERTY(BlueprintAssignable, Category = "Primordia|WorldTick") FOnWorldMutationApplied OnWorldMutationApplied;
	UPROPERTY(BlueprintAssignable, Category = "Primordia|WorldTick") FOnWorldMutationUnapplied OnWorldMutationUnapplied;

	/** Applies one committed mutation JSON (the "mutation" object of a world.mutation event). */
	UFUNCTION(BlueprintCallable, Category = "Primordia|WorldTick")
	bool ApplyMutationJson(const FString& MutationJson, const FString& WorldHash, int32 Tick);

private:
	void HandleBoltEvent(const FBoltEvent& Event);
	AActor* FindTaggedActor(FName Tag) const;
	bool ApplyLightLantern();
	bool ApplySetLight(double Light);
	bool ApplySetStorm(double Storm);
	bool ApplyWakeEntity(const FString& Entity);
	bool ApplyMoveEntity(const FString& Entity, double X, double Z, double Y);
	void ReportUnapplied(const FString& Kind, const FString& Reason);

	TSet<FString> AppliedKeys;
	FDelegateHandle EventHandle;
};
