// A scenery creature: a skeletal mesh (from the Creature Forge) that wanders on its own while the game runs.
#pragma once

#include "CoreMinimal.h"
#include "Animation/SkeletalMeshActor.h"
#include "PrimordiaCreatureActor.generated.h"

class UPrimordiaWanderComponent;

UCLASS()
class PRIMORDIAOSREALMBRIDGE_API APrimordiaCreatureActor : public ASkeletalMeshActor
{
	GENERATED_BODY()

public:
	APrimordiaCreatureActor(const FObjectInitializer& ObjectInitializer);

	UPROPERTY(VisibleAnywhere, BlueprintReadOnly, Category = "Creature")
	TObjectPtr<UPrimordiaWanderComponent> Wander;
};
