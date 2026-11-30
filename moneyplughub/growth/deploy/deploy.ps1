<#
  Brings the growth services up on this tailnet node.

    pwsh deploy/deploy.ps1                  # check, build, start, health-check
    pwsh deploy/deploy.ps1 -Expose          # also publish the public paths (/unsubscribe, /webhooks, /.well-known, /go, /postback, /api/app) through Tailscale Funnel
    pwsh deploy/deploy.ps1 -Down            # stop everything

  It does NOT apply schema.sql: run that once yourself in the Supabase SQL editor (or `supabase db push`).
#>
[CmdletBinding()]
param([switch]$Expose, [switch]$Down)

$ErrorActionPreference = 'Stop'
$growth  = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $growth '.env'
$compose = @('compose', '--env-file', $envFile, '-f', (Join-Path $PSScriptRoot 'compose.yaml'))

function Fail($msg) { Write-Host "x $msg" -ForegroundColor Red; exit 1 }
function Ok($msg)   { Write-Host "ok $msg" -ForegroundColor Green }

foreach ($tool in 'docker', 'tailscale', 'node') {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Fail "$tool is not on PATH." }
}

if ($Down) { & docker @compose down; exit $LASTEXITCODE }

if (-not (Test-Path $envFile)) { Fail "No .env. Copy .env.example to .env in $growth and fill it in." }

# Read .env without echoing any value.
$cfg = @{}
foreach ($line in Get-Content $envFile) {
  if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*(#.*)?$') { $cfg[$Matches[1]] = $Matches[2].Trim('"').Trim("'") }
}
$required = 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'MESH_INTAKE_TOKEN', 'UNSUB_SECRET', 'PUBLIC_BASE_URL',
            'RESEND_API_KEY', 'MAIL_FROM', 'MAIL_POSTAL_ADDRESS', 'SITE_URL', 'TELEMETRY_HOST_DIR',
            'MPH_ENGINE_DB_HOST_FILE', 'ALPP_SIGNING_KEY_HOST_FILE'
$missing = $required | Where-Object { -not $cfg[$_] }
if ($missing) { Fail "Missing in .env: $($missing -join ', ')" }
foreach ($secret in 'MESH_INTAKE_TOKEN', 'UNSUB_SECRET') {
  if ($cfg[$secret].Length -lt 32) { Fail "$secret must be at least 32 characters. Generate one with: node -e `"console.log(require('crypto').randomBytes(32).toString('base64url'))`"" }
}

# The mesh address in .env has to be this machine's, or the port binding fails.
$bindIp = if ($cfg['MESH_BIND_IP']) { $cfg['MESH_BIND_IP'] } else { '100.71.9.113' }
$port   = if ($cfg['PORT']) { $cfg['PORT'] } else { '8090' }
$tsIp   = (& tailscale ip -4 | Select-Object -First 1).Trim()
if ($tsIp -ne $bindIp) { Fail "This node's Tailscale address is $tsIp but MESH_BIND_IP is $bindIp. Fix .env or run this on the right node." }
Ok "tailnet address $tsIp"

Push-Location $growth
try {
  $keyPath = $cfg['ALPP_SIGNING_KEY_HOST_FILE']
  if (-not (Test-Path $keyPath)) {
    & node scripts/genkey.mjs $keyPath
    if ($LASTEXITCODE -ne 0) { Fail 'Could not create the signing key.' }
  }
  Ok 'signing key present'

  foreach ($p in 'MPH_ENGINE_DB_HOST_FILE', 'TELEMETRY_HOST_DIR') {
    if (-not (Test-Path $cfg[$p])) { Fail "$p points at $($cfg[$p]), which does not exist." }
  }
  $sources = Join-Path $PSScriptRoot 'telemetry-sources.json'
  if (-not (Test-Path $sources)) { Fail "No deploy/telemetry-sources.json. Copy telemetry-sources.example.json and point its queries at your real tables." }

  & node --test test/growth.test.mjs
  if ($LASTEXITCODE -ne 0) { Fail 'Tests failed; not deploying.' }
} finally { Pop-Location }

& docker @compose up -d --build
if ($LASTEXITCODE -ne 0) { Fail 'docker compose up failed.' }

$healthy = $false
foreach ($i in 1..20) {
  try { if ((Invoke-RestMethod "http://${bindIp}:${port}/health" -TimeoutSec 3).ok) { $healthy = $true; break } } catch { Start-Sleep -Seconds 2 }
}
if (-not $healthy) { & docker @compose logs --tail 40 intake; Fail "Intake did not become healthy on ${bindIp}:${port}." }
Ok "intake healthy on http://${bindIp}:${port} (tailnet only)"

if ($Expose) {
  # Only these public paths go out to the internet. The intake endpoint and the /admin control panel
  # stay tailnet-only (the panel also refuses anything that came through the proxy).
  foreach ($path in '/unsubscribe', '/webhooks', '/.well-known', '/go', '/postback', '/api/app') {
    & tailscale funnel --bg --set-path $path "http://${bindIp}:${port}$path"
    if ($LASTEXITCODE -ne 0) { Fail "tailscale funnel failed for $path. Is Funnel enabled for this node in the tailnet policy?" }
  }
  & tailscale funnel status
  Ok "public paths are served by Tailscale Funnel. PUBLIC_BASE_URL in .env must be this node's https://<name>.<tailnet>.ts.net address."
}

& docker @compose ps
