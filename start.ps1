param(
  [int]$Port = 3443,
  [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

if (-not (Test-Path (Join-Path $PSScriptRoot "node_modules"))) {
  Write-Host "Installing dependencies..." -ForegroundColor Cyan
  npm.cmd install
}

$env:PORT = "$Port"
$url = "http://localhost:$Port"

if (-not $NoBrowser) {
  Start-Job -ScriptBlock {
    param($targetUrl)
    Start-Sleep -Seconds 1
    Start-Process $targetUrl
  } -ArgumentList $url | Out-Null
}

Write-Host "Starting Mini-Agora on $url ..." -ForegroundColor Green
node src/server.mjs
