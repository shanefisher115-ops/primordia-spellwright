#include "TelemetrySubsystem.h"
#include "Engine/GameInstance.h"
#include "Engine/World.h"
#include "Misc/DateTime.h"
#include "Serialization/JsonWriter.h"
#include "Serialization/JsonSerializer.h"

void UTelemetrySubsystem::Initialize(FSubsystemCollectionBase& Collection)
{
Super::Initialize(Collection);

UDPReceiveSocket = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM)->CreateSocket(NAME_DGram, TEXT("PrimordiaTelemetrySocket"), false);

if (UDPReceiveSocket)
{
    UDPReceiveSocket->SetBroadcast(true);

    bool bIsValidIP = false;
    TargetAddress = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM)->CreateInternetAddr();
    TargetAddress->SetIp(TEXT("127.0.0.1"), bIsValidIP);
    TargetAddress->SetPort(9021);

    UE_LOG(LogTemp, Log, TEXT("[PrimordiaTelemetry] UDP Socket initialized successfully targeting port 9021."));
}

// Once a second while this game's world is ticking. (FCoreDelegates has no OnPostGarbageCollect in UE 5.4.)
TickDelegateHandle = FWorldDelegates::OnWorldTickStart.AddWeakLambda(this,
    [this, Elapsed = 0.0f](UWorld* TickedWorld, ELevelTick, float DeltaSeconds) mutable
    {
        const UGameInstance* OwningInstance = GetGameInstance();
        if (!OwningInstance || OwningInstance->GetWorld() != TickedWorld) return;
        Elapsed += DeltaSeconds;
        if (Elapsed < 1.0f) return;
        Elapsed = 0.0f;
        OnTick(DeltaSeconds);
    });
}

void UTelemetrySubsystem::Deinitialize()
{
FWorldDelegates::OnWorldTickStart.Remove(TickDelegateHandle);
TickDelegateHandle.Reset();
if (UDPReceiveSocket)
{
    UDPReceiveSocket->Close();
    ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM)->DestroySocket(UDPReceiveSocket);
    UDPReceiveSocket = nullptr;
}
Super::Deinitialize();
}

void UTelemetrySubsystem::SendTelemetryPacket(FString JobName, FString Status, float FrameDelta)
{
if (!UDPReceiveSocket || !TargetAddress.IsValid()) return;

TSharedPtr<FJsonObject> JsonObject = MakeShareable(new FJsonObject);
JsonObject->SetStringField(TEXT("jobName"), JobName);
JsonObject->SetStringField(TEXT("status"), Status);
JsonObject->SetNumberField(TEXT("frameDelta"), FrameDelta);
JsonObject->SetStringField(TEXT("timestamp"), FDateTime::UtcNow().ToIso8601());

FString OutputString;
TSharedRef<TJsonWriter<TCHAR>> Writer = TJsonWriterFactory<TCHAR>::Create(&OutputString);
FJsonSerializer::Serialize(JsonObject.ToSharedRef(), Writer);

FTCHARToUTF8 UTF8Data(*OutputString);
int32 BytesSent = 0;

UDPReceiveSocket->SendTo((uint8*)UTF8Data.Get(), UTF8Data.Length(), BytesSent, *TargetAddress);
}

void UTelemetrySubsystem::OnTick(float DeltaTime)
{
SendTelemetryPacket(TEXT("UE5_LiveFrame"), TEXT("RUNNING"), DeltaTime);
}
