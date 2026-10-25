// Maps the plugin's Shaders/ folder to /Plugin/PrimordiaGPU. This module loads at
// PostConfigInit so the mapping and the MCP global shader types exist before Unreal compiles
// its global shader map.
#include "Interfaces/IPluginManager.h"
#include "Misc/Paths.h"
#include "Modules/ModuleManager.h"
#include "ShaderCore.h"

class FMCPComputeBridgeModule : public IModuleInterface
{
public:
	virtual void StartupModule() override
	{
		const TSharedPtr<IPlugin> Plugin = IPluginManager::Get().FindPlugin(TEXT("PrimordiaGPU"));
		if (Plugin.IsValid())
		{
			AddShaderSourceDirectoryMapping(TEXT("/Plugin/PrimordiaGPU"), FPaths::Combine(Plugin->GetBaseDir(), TEXT("Shaders")));
		}
	}
};

IMPLEMENT_MODULE(FMCPComputeBridgeModule, MCPComputeBridge)
