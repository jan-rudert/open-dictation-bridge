<#
  Open Dictation Bridge - removes the registration created by install.ps1.
  Run:  powershell -ExecutionPolicy Bypass -File uninstall.ps1
  SPDX-License-Identifier: MIT
#>
$ErrorActionPreference = 'Stop'
$HostName = 'io.github.jan_rudert.open_dictation_bridge'

$key = "HKCU:\Software\Mozilla\NativeMessagingHosts\$HostName"
if (Test-Path $key) { Remove-Item -Path $key -Force }

$targetDir = Join-Path $env:LOCALAPPDATA 'OpenDictationBridge'
if (Test-Path $targetDir) { Remove-Item -Path $targetDir -Recurse -Force }

Write-Host 'Open Dictation Bridge registration removed.' -ForegroundColor Green
