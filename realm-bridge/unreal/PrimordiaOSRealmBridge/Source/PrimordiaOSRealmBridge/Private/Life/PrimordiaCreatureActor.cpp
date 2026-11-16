#include "Life/PrimordiaCreatureActor.h"

#include "Components/SkeletalMeshComponent.h"
#include "Life/PrimordiaWanderComponent.h"

APrimordiaCreatureActor::APrimordiaCreatureActor(const FObjectInitializer& ObjectInitializer)
	: Super(ObjectInitializer)
{
	Wander = CreateDefaultSubobject<UPrimordiaWanderComponent>(TEXT("Wander"));
	if (USkeletalMeshComponent* Skel = GetSkeletalMeshComponent())
	{
		Skel->SetMobility(EComponentMobility::Movable);
		Skel->SetCollisionEnabled(ECollisionEnabled::NoCollision);
		Skel->SetGenerateOverlapEvents(false);
		// Far-off creatures animate less often; a realm has hundreds of them.
		Skel->bEnableUpdateRateOptimizations = true;
		Skel->VisibilityBasedAnimTickOption = EVisibilityBasedAnimTickOption::OnlyTickPoseWhenRendered;
	}
}
