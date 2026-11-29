using UnrealBuildTool;

public class PrimordiaOSRealmBridge : ModuleRules
{
	public PrimordiaOSRealmBridge(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
		CppStandard = CppStandardVersion.Cpp20;

		PublicDependencyModuleNames.AddRange(new string[]
		{
			"LevelSequence",  // Atlas live mode stops the map's recorded day (Life/PrimordiaAtlasLiveSubsystem)
			"MovieScene",
			"Core",
			"CoreUObject",
			"Engine",
			"InputCore",
			"DeveloperSettings",
			"Json",
			"JsonUtilities",
			"ProceduralMeshComponent",  // Atlas live mode adds what the world grew (Life/PrimordiaAtlasLiveSubsystem)
			"Niagara",
		});

		PrivateDependencyModuleNames.AddRange(new string[]
		{
			"WebSockets",
			"NiagaraCore",
			"RenderCore",
		});

		// Editor-viewport camera for glyph billboarding during live editor previews.
		if (Target.bBuildEditor)
		{
			PrivateDependencyModuleNames.Add("UnrealEd");
		}
	}
}
