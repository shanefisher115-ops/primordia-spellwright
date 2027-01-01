#include "CoreMinimal.h"
#include "Misc/AutomationTest.h"
#if WITH_DEV_AUTOMATION_TESTS
#include "Engine/Engine.h"
#include "Engine/World.h"
#include "Misc/FileHelper.h"
#include "PrimordiaCognitionSubsystem.h"

IMPLEMENT_SIMPLE_AUTOMATION_TEST(FCastLaneProof, "Primordia.LiveCast",
                                 EAutomationTestFlags::EditorContext | EAutomationTestFlags::EngineFilter)
bool FCastLaneProof::RunTest(const FString &)
{
    UWorld *World = UWorld::CreateWorld(EWorldType::Game, false, TEXT("CastProof"), GetTransientPackage());
    GEngine->CreateNewWorldContext(EWorldType::Game).SetCurrentWorld(World);
    World->InitializeActorsForPlay(FURL());
    World->BeginPlay();
    auto *Cog = World->GetSubsystem<UPrimordiaCognitionSubsystem>();
    if (TestNotNull(TEXT("Cognition"), Cog))
    {
        TArray<FString> Issues;
        TestEqual(TEXT("queued"),
                  Cog->CastSpell(TEXT("spell witness : chronicle {\n realm realm_omniscience\n world.log "
                                      "message=\"lane seven witness\"\n}\n"),
                                 Issues),
                  1);
        Cog->RunCycleNow();
        const double End = FPlatformTime::Seconds() + 10;
        while (FPlatformTime::Seconds() < End && (Cog->GetCastCursor() < 4 || Cog->GetCastRingDepth()))
        {
            Cog->Tick(0.01f);
            FPlatformProcess::Sleep(0.01f);
        }
        int64 Cursor = 0, Missed = 0;
        auto Events = Cog->ReadCastEvents(Cursor, Missed);
        TArray<FString> Lines;
        FFileHelper::LoadFileToStringArray(Lines, *Cog->GetCastReceiptPath());
        AddInfo(FString::Printf(TEXT("events=%d missed=%lld receipts=%d last=%s"), Events.Num(), Missed, Lines.Num(),
                                *Cog->GetLastCastRefusal()));
        TestTrue(TEXT("admitted and executed"), Events.Num() >= 4 && Events[0].Phase == EPrimordiaCastPhase::Begun &&
                                                    Events[1].Phase == EPrimordiaCastPhase::StepStarted &&
                                                    Events[2].Phase == EPrimordiaCastPhase::StepSucceeded &&
                                                    Events[3].Phase == EPrimordiaCastPhase::Completed &&
                                                    Events[3].SpellId == Events[0].SpellId &&
                                                    Events[0].SpellName == FName("witness"));
        TestTrue(TEXT("durable"), Lines.Num() >= 4 && Missed == 0);
    }
    GEngine->DestroyWorldContext(World);
    World->DestroyWorld(false);
    return true;
}
#endif
