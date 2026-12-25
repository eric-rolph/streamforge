param(
  [string]$ExtensionId = "acaaefdffmhdgdkaplelmbfdadaoahnk"
)

$ErrorActionPreference = "Stop"

$CompanionDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$HostScript = Join-Path $CompanionDir "host.mjs"
$CmdWrapper = Join-Path $CompanionDir "streamforge-host.cmd"
$ManifestPath = Join-Path $CompanionDir "com.streamforge.companion.json"
$HostName = "com.streamforge.companion"

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  throw "Node.js not found on PATH. Install Node.js >= 20 first."
}
$NodeExe = $NodeCmd.Source

# Generate Windows wrapper script
$CmdContent = "@echo off`r`n`"$NodeExe`" `"$HostScript`" %*`r`n"
Set-Content -Path $CmdWrapper -Value $CmdContent -Encoding ASCII

# Generate Native Messaging manifest
$Manifest = @{
  name = $HostName
  description = "StreamForge Free Local FFmpeg Companion"
  path = $CmdWrapper
  type = "stdio"
  allowed_origins = @("chrome-extension://$ExtensionId/")
} | ConvertTo-Json -Depth 4
Set-Content -Path $ManifestPath -Value $Manifest -Encoding UTF8

# Register in HKCU (no admin rights required)
$RegKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
New-Item -Path $RegKey -Force | Out-Null
Set-ItemProperty -Path $RegKey -Name "(Default)" -Value $ManifestPath

Write-Host "StreamForge FFmpeg Companion installed successfully." -ForegroundColor Green
Write-Host "  Registry key : $RegKey"
Write-Host "  Manifest     : $ManifestPath"
Write-Host "  Wrapper      : $CmdWrapper"
Write-Host "  Extension ID : $ExtensionId"
Write-Host ""
Write-Host "Reload StreamForge in chrome://extensions and click 'Re-test' in Settings."
