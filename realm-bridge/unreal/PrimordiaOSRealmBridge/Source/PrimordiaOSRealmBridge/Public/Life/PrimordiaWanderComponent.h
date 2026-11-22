// Simple, cheap wandering for scenery creatures: idle a while, pick a spot near the herd, turn, walk there
// playing the walk clip, idle again. No navmesh, no AI controller: the creature follows one ground actor's
// surface with a line trace against that actor only, so it never climbs onto roofs or trees.
//
// Herds stay together through UPrimordiaHerdSubsystem: every member with the same HerdId walks toward points
// around one shared focus, and that focus drifts within RoamRadius of home now and then.
#pragma once

#include "CoreMinimal.h"
#include "Components/ActorComponent.h"
#include "Subsystems/WorldSubsystem.h"
#include "PrimordiaWanderComponent.generated.h"

class UAnimationAsset;
class USkeletalMeshComponent;

UCLASS()
class PRIMORDIAOSREALMBRIDGE_API UPrimordiaHerdSubsystem : public UWorldSubsystem
{
	GENERATED_BODY()

public:
	/** The point a herd is gathering around now; moves to a new spot within Radius of Home every so often. */
	FVector Focus(FName Herd, const FVector& Home, float Radius, float Now);

private:
	struct FHerd
	{
		FVector Focus = FVector::ZeroVector;
		float NextMove = 0.f;
	};
	TMap<FName, FHerd> Herds;
};

UENUM(BlueprintType)
enum class EPrimordiaWanderState : uint8
{
	Idle,
	Walk,
};

UCLASS(ClassGroup = (PrimordiaOS), meta = (BlueprintSpawnableComponent))
class PRIMORDIAOSREALMBRIDGE_API UPrimordiaWanderComponent : public UActorComponent
{
	GENERATED_BODY()

public:
	UPrimordiaWanderComponent();

	/** Where the creature lives; zero means "where it stands when play begins". */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander")
	FVector Home = FVector::ZeroVector;

	/** How far (cm) the herd's gathering point may drift from Home. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander", meta = (ClampMin = "0"))
	float RoamRadius = 1200.f;

	/** How far (cm) a member strays from the herd's gathering point. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander", meta = (ClampMin = "0"))
	float ClusterRadius = 300.f;

	/** Members sharing a HerdId gather together; None wanders alone. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander")
	FName HerdId = NAME_None;

	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander", meta = (ClampMin = "1"))
	float WalkSpeed = 100.f;

	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander")
	float TurnRate = 160.f;

	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander")
	FVector2D IdleSeconds = FVector2D(2.5f, 8.f);

	/** Added to the walking direction's yaw: the Creature Forge's models face +Y, so -90. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander")
	float YawOffset = -90.f;

	/** The actor whose surface the creature walks on (the terrain); traces hit nothing else. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander")
	TObjectPtr<AActor> Ground;

	/** More ground laid over Ground since the map was built (Atlas live mode's growth); the highest surface wins. */
	UPROPERTY(Transient, BlueprintReadWrite, Category = "Wander")
	TArray<TObjectPtr<AActor>> ExtraGrounds;

	/** Water surface height (cm): land animals keep above it, floating ones stay on it. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander")
	float WaterZ = 0.f;

	/** Swims on the water instead of walking on land (ducks). */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander")
	bool bFloats = false;

	/** Steepest ground (normal Z) a creature will walk to. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander")
	float MinGroundNormalZ = 0.82f;

	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander|Animation")
	TObjectPtr<UAnimationAsset> WalkAnim;

	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander|Animation")
	TObjectPtr<UAnimationAsset> IdleAnim;

	/** Walk clip speed; raise it for creatures whose stride covers less ground than their pace. */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Wander|Animation")
	float WalkPlayRate = 1.f;

	UPROPERTY(VisibleInstanceOnly, BlueprintReadOnly, Category = "Wander")
	EPrimordiaWanderState State = EPrimordiaWanderState::Idle;

	/** Driven by a simulation (Atlas's Living Hour): goes where it is told instead of choosing for itself. */
	UPROPERTY(VisibleInstanceOnly, BlueprintReadOnly, Category = "Wander")
	bool bDriven = false;

	/** Head for Destination (cm) at Speed (cm/s), walking or running with the walk clip, idling once there. */
	UFUNCTION(BlueprintCallable, Category = "Wander")
	void DriveTo(const FVector& Destination, float Speed);

	/** Put the owner on the ground (or the water) where it stands now. */
	UFUNCTION(BlueprintCallable, Category = "Wander")
	void SnapToGround();

	/** Has it found ground under it (or water, for floaters)? Until then it hangs where it was spawned. */
	bool IsGrounded() const { return bGrounded; }

protected:
	virtual void BeginPlay() override;
	virtual void TickComponent(float DeltaTime, ELevelTick TickType, FActorComponentTickFunction* ThisTickFunction) override;

private:
	bool GroundAt(const FVector& Where, FVector& OutPoint, FVector& OutNormal) const;
	bool PickTarget();
	void Play(UAnimationAsset* Anim, float Rate);

	void TickDriven(float DeltaTime);

	TWeakObjectPtr<USkeletalMeshComponent> Mesh;
	FVector Driven = FVector::ZeroVector;
	float DrivenSpeed = 100.f;
	FRandomStream Rng;
	FVector Target = FVector::ZeroVector;
	float IdleLeft = 0.f;
	float GroundCheck = 0.f;
	float GroundZ = 0.f;
	bool bGrounded = false;
	int32 Stuck = 0;
};
