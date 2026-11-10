<#
Renders frames of a Level Sequence through a camera (render_sequence.py), and optionally joins them into a GIF.

  pwsh ue_sequence.ps1 -Map /PrimordiaOSRealmBridge/Maps/AtlasEarth -Sequence /PrimordiaOSRealmBridge/AtlasEarth/LS_AtlasDay `
      -Camera DayCamera -Frames 330:1230:15 -OutDir C:\...\frames -Gif C:\...\day.gif

From Git Bash, prefix with MSYS_NO_PATHCONV=1, or the /PrimordiaOSRealmBridge/... paths are rewritten.
Like ue_run.ps1 it launches the full editor with the realm bridge's auto-connect off. Tell Shane first: an
Unreal window opens and closes by itself, and pressing Play in it changes what gets captured.
#>
param(
    [Parameter(Mandatory)] [string]$Map,
    [Parameter(Mandatory)] [string]$Sequence,
    [Parameter(Mandatory)] [string]$Frames,
    [Parameter(Mandatory)] [string]$OutDir,
    [string]$Camera = "HeroCamera",
    [string]$Gif,
    [int]$GifMs = 110,
    [string]$Size = "1280x720",
    [int]$ShotDelay = 75,
    [int]$TimeoutSec = 1500,
    [string]$Engine = "C:\Program Files\Epic Games\UE_5.4\Engine\Binaries\Win64",
    [string]$Project = "C:\Users\Shane\Documents\Unreal Projects\PrimordiaRealms\PrimordiaRealms.uproject"
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = Join-Path (Split-Path -Parent $Project) "Saved\Logs"
New-Item -ItemType Directory -Force $OutDir | Out-Null
Get-ChildItem $OutDir -Filter "frame_*.png" -ErrorAction SilentlyContinue | Remove-Item
Remove-Item (Join-Path $OutDir "done.txt") -ErrorAction SilentlyContinue

$env:PRIM_MAP = $Map; $env:PRIM_SEQUENCE = $Sequence; $env:PRIM_CAMERA = $Camera; $env:PRIM_OUT_DIR = $OutDir
$env:PRIM_FRAMES = $Frames; $env:PRIM_SIZE = $Size; $env:PRIM_SHOT_DELAY = "$ShotDelay"
$render = Join-Path $here "render_sequence.py"
$p = Start-Process "$Engine\UnrealEditor.exe" -PassThru -ArgumentList "`"$Project`"", "-ExecCmds=`"py $render`"",
    "-ini:Game:[/Script/PrimordiaOSRealmBridge.PrimordiaBridgeSettings]:bAutoConnect=False",
    "-unattended", "-nosplash", "-nop4", "-log=RealmLookdevSequence.log"
$done = Join-Path $OutDir "done.txt"
$deadline = (Get-Date).AddSeconds($TimeoutSec)
while (-not (Test-Path $done) -and (Get-Date) -lt $deadline -and -not $p.HasExited) { Start-Sleep 5 }
Start-Sleep 5
if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
Select-String -Path "$logDir\RealmLookdevSequence.log" -Pattern "RenderSequence|LogPython: Error" | ForEach-Object { $_.Line }
$pngs = @(Get-ChildItem $OutDir -Filter "frame_*.png" | Sort-Object Name)
if (-not (Test-Path $done)) { throw "sequence render did not finish ($($pngs.Count) frames); see $logDir\RealmLookdevSequence.log" }
"frames: $($pngs.Count) in $OutDir"

if ($Gif) {
    # Pillow joins the frames; half size keeps the GIF small enough to share.
    $py = @'
import sys
from PIL import Image
frames = [Image.open(p).convert("RGB") for p in sys.argv[3:]]
frames = [f.resize((f.width // 2, f.height // 2), Image.LANCZOS).quantize(colors=192, method=Image.Quantize.MEDIANCUT) for f in frames]
frames[0].save(sys.argv[1], save_all=True, append_images=frames[1:], duration=int(sys.argv[2]), loop=0, optimize=True)
'@
    $script = Join-Path $OutDir "make_gif.py"
    Set-Content -Path $script -Value $py -Encoding utf8
    & python $script $Gif $GifMs @($pngs.FullName)
    if ($LASTEXITCODE) { throw "GIF assembly failed" }
    Get-Item $Gif | Select-Object FullName, Length
}
