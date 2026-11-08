# Runs the MoneyPlugHub closed beta from web/.env.beta and restarts it if it stops.
# Logs go to web/logs/server-YYYYMMDD.log. See web/DEPLOY.md.
#   powershell -ExecutionPolicy Bypass -File web\scripts\run-beta.ps1
$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 would otherwise write the server's output to the log as UTF-16.
$PSDefaultParameterValues["Out-File:Encoding"] = "utf8"
$web = Split-Path -Parent $PSScriptRoot
# Relative paths in .env.beta (like MPH_DATA_DIR) are relative to the moneyplughub folder.
Set-Location (Split-Path -Parent $web)
$envFile = Join-Path $web ".env.beta"
if (-not (Test-Path $envFile)) {
  Write-Error "Missing $envFile. Copy web\.env.beta.example to web\.env.beta and fill it in (see web\DEPLOY.md)."
  exit 1
}
$logDir = Join-Path $web "logs"
New-Item -ItemType Directory -Force $logDir | Out-Null
$server = Join-Path $web "server.mjs"

while ($true) {
  $log = Join-Path $logDir ("server-" + (Get-Date -Format "yyyyMMdd") + ".log")
  Add-Content $log "[$(Get-Date -Format s)] starting"
  & node --no-warnings "--env-file=$envFile" $server *>> $log
  Add-Content $log "[$(Get-Date -Format s)] stopped (exit code $LASTEXITCODE); restarting in 5 seconds"
  Start-Sleep -Seconds 5
}
