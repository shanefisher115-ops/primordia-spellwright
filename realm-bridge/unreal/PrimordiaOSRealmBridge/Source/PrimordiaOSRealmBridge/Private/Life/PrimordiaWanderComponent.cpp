#include "Life/PrimordiaWanderComponent.h"

#include "Animation/AnimationAsset.h"
#include "Components/PrimitiveComponent.h"
#include "Components/SkeletalMeshComponent.h"
#include "Engine/World.h"
#include "GameFramework/Actor.h"

FVector UPrimordiaHerdSubsystem::Focus(FName Herd, const FVector& Home, float Radius, float Now)
{
	FHerd& H = Herds.FindOrAdd(Herd);
	if (H.NextMove <= 0.f)
	{
		H.Focus = Home;
		H.NextMove = Now + FMath::FRandRange(15.f, 35.f);
	}
	else if (Now >= H.NextMove)
	{
		const FVector2D Off = FMath::RandPointInCircle(Radius);
		H.Focus = Home + FVector(Off.X, Off.Y, 0.f);
		H.NextMove = Now + FMath::FRandRange(20.f, 45.f);
	}
	return H.Focus;
}

UPrimordiaWanderComponent::UPrimordiaWanderComponent()
{
	PrimaryComponentTick.bCanEverTick = true;
	PrimaryComponentTick.bStartWithTickEnabled = true;
}

void UPrimordiaWanderComponent::BeginPlay()
{
	Super::BeginPlay();
	AActor* Owner = GetOwner();
	Mesh = Owner->FindComponentByClass<USkeletalMeshComponent>();
	Rng.Initialize(GetTypeHash(Owner->GetName()));
	if (Home.IsNearlyZero())
	{
		Home = Owner->GetActorLocation();
	}
	GroundZ = Owner->GetActorLocation().Z;
	IdleLeft = Rng.FRandRange(0.f, IdleSeconds.Y);  // herds don't all set off at once
	State = EPrimordiaWanderState::Idle;
	Play(IdleAnim, Rng.FRandRange(0.85f, 1.15f));
}

bool UPrimordiaWanderComponent::GroundAt(const FVector& Where, FVector& OutPoint, FVector& OutNormal) const
{
	if (bFloats)
	{
		OutPoint = FVector(Where.X, Where.Y, WaterZ);
		OutNormal = FVector::UpVector;
		return true;
	}
	UPrimitiveComponent* Surface = Ground ? Cast<UPrimitiveComponent>(Ground->GetRootComponent()) : nullptr;
	if (!Surface)
	{
		OutPoint = FVector(Where.X, Where.Y, GroundZ);
		OutNormal = FVector::UpVector;
		return true;
	}
	const FVector Start(Where.X, Where.Y, Where.Z + 5000.f);
	const FVector End(Where.X, Where.Y, Where.Z - 5000.f);
	FCollisionQueryParams Params(SCENE_QUERY_STAT(PrimordiaWander), true);
	bool bFound = false;
	auto Trace = [&](UPrimitiveComponent* Component)
	{
		FHitResult Hit;
		if (Component && Component->LineTraceComponent(Hit, Start, End, Params) && (!bFound || Hit.ImpactPoint.Z > OutPoint.Z))
		{
			OutPoint = Hit.ImpactPoint;
			OutNormal = Hit.ImpactNormal;
			bFound = true;
		}
	};
	Trace(Surface);
	for (const TObjectPtr<AActor>& Extra : ExtraGrounds)
	{
		Trace(IsValid(Extra) ? Cast<UPrimitiveComponent>(Extra->GetRootComponent()) : nullptr);
	}
	return bFound;
}

bool UPrimordiaWanderComponent::PickTarget()
{
	const FVector Here = GetOwner()->GetActorLocation();
	FVector Centre = Home;
	if (!HerdId.IsNone())
	{
		if (UPrimordiaHerdSubsystem* Herds = GetWorld()->GetSubsystem<UPrimordiaHerdSubsystem>())
		{
			Centre = Herds->Focus(HerdId, Home, RoamRadius, GetWorld()->GetTimeSeconds());
		}
	}
	const float Spread = HerdId.IsNone() ? RoamRadius : ClusterRadius;
	for (int32 Try = 0; Try < 8; ++Try)
	{
		const FVector2D Off = FVector2D(Rng.FRandRange(-1.f, 1.f), Rng.FRandRange(-1.f, 1.f)) * Spread;
		const FVector Probe(Centre.X + Off.X, Centre.Y + Off.Y, Here.Z);
		if (FVector::Dist2D(Probe, Here) < 60.f)
		{
			continue;
		}
		FVector Point, Normal;
		if (!GroundAt(Probe, Point, Normal))
		{
			continue;
		}
		if (!bFloats && (Point.Z < WaterZ + 25.f || Normal.Z < MinGroundNormalZ))
		{
			continue;  // land animals keep out of the water and off steep ground
		}
		Target = Point;
		return true;
	}
	return false;
}

void UPrimordiaWanderComponent::Play(UAnimationAsset* Anim, float Rate)
{
	USkeletalMeshComponent* Skel = Mesh.Get();
	if (!Skel || !Anim)
	{
		return;
	}
	Skel->SetAnimationMode(EAnimationMode::AnimationSingleNode);
	Skel->PlayAnimation(Anim, true);
	Skel->SetPlayRate(Rate);
	Skel->SetPosition(Rng.FRandRange(0.f, Anim->GetPlayLength()), false);
}

void UPrimordiaWanderComponent::DriveTo(const FVector& Destination, float Speed)
{
	if (!Mesh.IsValid() && GetOwner())
	{
		Mesh = GetOwner()->FindComponentByClass<USkeletalMeshComponent>();
	}
	bDriven = true;
	Driven = Destination;
	DrivenSpeed = FMath::Max(10.f, Speed);
	// Far behind (a missed update, or just arrived on the scene): be there now rather than run across the map.
	if (GetOwner() && FVector::Dist2D(GetOwner()->GetActorLocation(), Destination) > 2500.f)
	{
		GetOwner()->SetActorLocation(FVector(Destination.X, Destination.Y, GetOwner()->GetActorLocation().Z));
		SnapToGround();
	}
}

void UPrimordiaWanderComponent::SnapToGround()
{
	AActor* Owner = GetOwner();
	FVector Point, Normal;
	bGrounded = Owner && GroundAt(Owner->GetActorLocation(), Point, Normal);
	if (bGrounded)
	{
		GroundZ = Point.Z;
		Owner->SetActorLocation(FVector(Owner->GetActorLocation().X, Owner->GetActorLocation().Y, Point.Z));
	}
}

void UPrimordiaWanderComponent::TickDriven(float DeltaTime)
{
	AActor* Owner = GetOwner();
	FVector Loc = Owner->GetActorLocation();
	const FVector ToTarget(Driven.X - Loc.X, Driven.Y - Loc.Y, 0.f);
	const float Dist = ToTarget.Size();
	const bool bMove = Dist > 30.f;
	if (bMove && State != EPrimordiaWanderState::Walk)
	{
		State = EPrimordiaWanderState::Walk;
		Play(WalkAnim, FMath::Clamp(DrivenSpeed / FMath::Max(WalkSpeed, 1.f), 0.6f, 3.f) * WalkPlayRate);
	}
	else if (!bMove && State != EPrimordiaWanderState::Idle)
	{
		State = EPrimordiaWanderState::Idle;
		Play(IdleAnim, 1.f);
	}
	if (!bMove)
	{
		return;
	}
	FRotator Rot = Owner->GetActorRotation();
	const float Want = FMath::RadiansToDegrees(FMath::Atan2(ToTarget.Y, ToTarget.X)) + YawOffset;
	const float Delta = FMath::FindDeltaAngleDegrees(Rot.Yaw, Want);
	Rot.Yaw += FMath::Clamp(Delta, -TurnRate * 2.f * DeltaTime, TurnRate * 2.f * DeltaTime);
	Loc += ToTarget / Dist * FMath::Min(DrivenSpeed * DeltaTime, Dist);
	GroundCheck -= DeltaTime;
	if (GroundCheck <= 0.f)
	{
		FVector Point, Normal;
		if (GroundAt(Loc, Point, Normal))
		{
			GroundZ = Point.Z;
			if (!bGrounded)
			{
				bGrounded = true;
				Loc.Z = GroundZ;  // first ground under it (its land just streamed in): be on it, not falling to it
			}
		}
		GroundCheck = 0.15f;
	}
	Loc.Z = FMath::FInterpTo(Loc.Z, GroundZ, DeltaTime, 8.f);
	Owner->SetActorLocationAndRotation(Loc, Rot);
}

void UPrimordiaWanderComponent::TickComponent(float DeltaTime, ELevelTick TickType, FActorComponentTickFunction* ThisTickFunction)
{
	Super::TickComponent(DeltaTime, TickType, ThisTickFunction);
	if (bDriven)
	{
		TickDriven(DeltaTime);
		return;
	}
	AActor* Owner = GetOwner();

	if (State == EPrimordiaWanderState::Idle)
	{
		IdleLeft -= DeltaTime;
		if (IdleLeft > 0.f)
		{
			return;
		}
		if (PickTarget())
		{
			State = EPrimordiaWanderState::Walk;
			Stuck = 0;
			Play(WalkAnim, WalkPlayRate);
		}
		else
		{
			IdleLeft = Rng.FRandRange(IdleSeconds.X, IdleSeconds.Y);
		}
		return;
	}

	// Walking: turn toward the target, step forward once roughly facing it, follow the ground.
	FVector Loc = Owner->GetActorLocation();
	const FVector ToTarget = FVector(Target.X - Loc.X, Target.Y - Loc.Y, 0.f);
	const float Dist = ToTarget.Size();
	if (Dist < 40.f || ++Stuck > 3000)
	{
		State = EPrimordiaWanderState::Idle;
		IdleLeft = Rng.FRandRange(IdleSeconds.X, IdleSeconds.Y);
		Play(IdleAnim, Rng.FRandRange(0.85f, 1.15f));
		return;
	}
	const float Want = FMath::RadiansToDegrees(FMath::Atan2(ToTarget.Y, ToTarget.X)) + YawOffset;
	FRotator Rot = Owner->GetActorRotation();
	const float Delta = FMath::FindDeltaAngleDegrees(Rot.Yaw, Want);
	Rot.Yaw += FMath::Clamp(Delta, -TurnRate * DeltaTime, TurnRate * DeltaTime);
	if (FMath::Abs(Delta) < 50.f)
	{
		const FVector Step = ToTarget / Dist * FMath::Min(WalkSpeed * DeltaTime, Dist);
		Loc += Step;
	}
	GroundCheck -= DeltaTime;
	if (GroundCheck <= 0.f)
	{
		FVector Point, Normal;
		if (GroundAt(Loc, Point, Normal))
		{
			GroundZ = Point.Z;
			if (!bGrounded)
			{
				bGrounded = true;
				Loc.Z = GroundZ;  // first ground under it (its land just streamed in): be on it, not falling to it
			}
		}
		GroundCheck = 0.15f;
	}
	Loc.Z = FMath::FInterpTo(Loc.Z, GroundZ, DeltaTime, 8.f);
	Owner->SetActorLocationAndRotation(Loc, Rot);
}
