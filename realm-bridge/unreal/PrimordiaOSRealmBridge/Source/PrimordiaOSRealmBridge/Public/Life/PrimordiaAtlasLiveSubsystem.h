// Watches Atlas Earth live. In a map built by build_atlas_earth.py (it has an actor tagged AtlasTerrain), this
// subsystem dials the Living Hour's stream (studio-wt living-hour/stream.mjs, PRS-1 envelopes) and shows what Atlas
// decides: every entity becomes a Creature Forge actor that walks where Atlas says, the sun follows Atlas's clock,
// and events appear on screen. Unreal decides nothing.
//
// While the stream is connected the map's baked life (actors tagged AtlasBaked: wandering animals and the townsfolk
// of the recorded day) is hidden and the day sequence stopped; without a stream the map plays as built.
//
// atlas.LiveUrl (default ws://127.0.0.1:7781) picks the stream; atlas.Live 0 turns it off.
//
// Players act through Atlas, never around it: Act() sends what the player does (kill a wolf, drive one off, give a
// house food); Atlas decides what it means, records it in history and answers. Console: atlas.Act <action> <target>
// [food], for example "atlas.Act kill nearest:wolf" or "atlas.Act give 0:house-2 25".
#pragma once

#include "CoreMinimal.h"
#include "Subsystems/WorldSubsystem.h"
#include "PrimordiaAtlasLiveSubsystem.generated.h"

class APrimordiaCreatureActor;
class IWebSocket;
class UAnimationAsset;
class UMaterialInterface;
class USkeletalMesh;

DECLARE_DYNAMIC_MULTICAST_DELEGATE_TwoParams(FPrimordiaAtlasEvent, const FString&, Kind, const FString&, Text);

UCLASS()
class PRIMORDIAOSREALMBRIDGE_API UPrimordiaAtlasLiveSubsystem : public UTickableWorldSubsystem
{
	GENERATED_BODY()

public:
	virtual bool ShouldCreateSubsystem(UObject* Outer) const override;
	virtual void OnWorldBeginPlay(UWorld& InWorld) override;
	virtual void Deinitialize() override;
	virtual void Tick(float DeltaTime) override;
	virtual TStatId GetStatId() const override;

	/** What Atlas reported happening, as it happened (wolf attacks, hunts, trades, quarrels...). */
	UPROPERTY(BlueprintAssignable, Category = "PrimordiaOS|Atlas")
	FPrimordiaAtlasEvent OnAtlasEvent;

	UFUNCTION(BlueprintPure, Category = "PrimordiaOS|Atlas")
	bool IsLive() const { return bLive; }

	UFUNCTION(BlueprintPure, Category = "PrimordiaOS|Atlas")
	FString Clock() const { return ClockText; }

	UFUNCTION(BlueprintPure, Category = "PrimordiaOS|Atlas")
	int32 NumEntities() const { return Entities.Num(); }

	/** The player does something; Atlas decides what it means. Target: an entity id, a house key or "nearest:<type>". */
	UFUNCTION(BlueprintCallable, Category = "PrimordiaOS|Atlas")
	bool Act(const FString& Action, const FString& Target, int32 Food = 0);

	/** Act on an actor Atlas is showing (one of its creatures or townsfolk). */
	UFUNCTION(BlueprintCallable, Category = "PrimordiaOS|Atlas")
	bool ActOn(const FString& Action, AActor* Target);

	/** The Atlas entity id an actor stands for, or empty. */
	UFUNCTION(BlueprintPure, Category = "PrimordiaOS|Atlas")
	FString EntityIdOf(const AActor* Actor) const;

	/** Who the player is to Atlas (the actor id its history records). */
	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "PrimordiaOS|Atlas")
	FString PlayerId = TEXT("player:1");

	UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "PrimordiaOS|Atlas")
	FString PlayerName = TEXT("A stranger");

private:
	struct FKit
	{
		TObjectPtr<USkeletalMesh> Mesh = nullptr;
		TObjectPtr<UAnimationAsset> Walk = nullptr;
		TObjectPtr<UAnimationAsset> Idle = nullptr;
	};

	void Connect();
	void Handle(const FString& Text);
	void GoLive();
	void ApplyEntity(const FString& Id, const TSharedPtr<class FJsonObject>& Payload, bool bRetire);
	void ApplyClock(const TSharedPtr<class FJsonObject>& Payload);
	const FKit* KitFor(const FString& Forge);

	TSharedPtr<IWebSocket> Socket;
	TArray<FString> Inbox;
	FCriticalSection InboxLock;
	TMap<FString, TWeakObjectPtr<APrimordiaCreatureActor>> Entities;
	TMap<FString, FKit> Kits;
	TWeakObjectPtr<AActor> Terrain;
	TWeakObjectPtr<AActor> Sun;
	TObjectPtr<UMaterialInterface> Look = nullptr;
	FString ClockText;
	double NextDial = 0.0;
	bool bAtlasMap = false;
	bool bLive = false;
};
