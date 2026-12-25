$ErrorActionPreference = "Stop"

$HostName = "com.streamforge.companion"
$RegKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
if (Test-Path $RegKey) {
  Remove-Item -Path $RegKey -Force
  Write-Host "Removed registry key: $RegKey" -ForegroundColor Green
} else {
  Write-Host "StreamForge Companion registry key was not installed."
}

$CompanionDir = Split-Path -Parent $MyInvocation.MyCommand.Path
foreach ($f in @("streamforge-host.cmd", "com.streamforge.companion.json")) {
  $p = Join-Path $CompanionDir $f
  if (Test-Path $p) { Remove-Item $p -Force }
}
