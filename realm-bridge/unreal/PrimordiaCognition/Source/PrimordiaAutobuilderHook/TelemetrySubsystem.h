#pragma once

#include "CoreMinimal.h"
#include "Subsystems/GameInstanceSubsystem.h"
#include "Sockets.h"
#include "SocketSubsystem.h"
#include "TelemetrySubsystem.generated.h"

UCLASS()
class PRIMORDIAAUTOBUILDERHOOK_API UTelemetrySubsystem : public UGameInstanceSubsystem
{
GENERATED_BODY()

public:
virtual void Initialize(FSubsystemCollectionBase& Collection) override;
virtual void Deinitialize() override;

UFUNCTION(BlueprintCallable, Category = "Primordia|Telemetry")
void SendTelemetryPacket(FString JobName, FString Status, float FrameDelta);

private:
FSocket* UDPReceiveSocket;
TSharedPtr<FInternetAddr> TargetAddress;

void OnTick(float DeltaTime);
FDelegateHandle TickDelegateHandle;
};
