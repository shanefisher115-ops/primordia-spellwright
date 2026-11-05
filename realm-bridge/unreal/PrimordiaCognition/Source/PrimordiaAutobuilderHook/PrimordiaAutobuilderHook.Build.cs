using UnrealBuildTool;

public class PrimordiaRealms : ModuleRules
{
public PrimordiaRealms(ReadOnlyTargetRules Target) : base(Target)
{
    PCHUsage = PCHUsageMode.UseSharedPCHs;

    PublicDependencyModuleNames.AddRange(new string[] { 
        "Core", 
        "CoreUObject", 
        "Engine", 
        "InputCore",
        "Sockets",
        "Networking",
        "Json",
        "JsonUtilities"
    });

    PrivateDependencyModuleNames.AddRange(new string[] { });
}
}
