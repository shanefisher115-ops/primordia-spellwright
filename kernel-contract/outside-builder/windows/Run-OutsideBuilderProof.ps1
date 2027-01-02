$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $PSScriptRoot
Set-Location $here
node run-proof.mjs
if ($LASTEXITCODE -ne 0) { throw "Outside-builder proof failed. Exact output appended to failure-ledger.jsonl" }
node hosted-gate.mjs
Write-Host "Hosted gate exit $LASTEXITCODE means PENDING tenant secret, not a pass."
