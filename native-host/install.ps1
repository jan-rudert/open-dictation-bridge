<#
  Open Dictation Bridge - registers Dragon's Firefox browser host for this extension.

  What it does (current user only, no admin rights needed):
    1. Finds Dragon's Firefox host program (dgnria_nmhost_FF.exe).
    2. Writes a small JSON file to %LOCALAPPDATA%\OpenDictationBridge\.
    3. Adds one registry entry under HKCU\Software\Mozilla\NativeMessagingHosts\.
  Nothing in the Dragon installation is changed.

  Run:  powershell -ExecutionPolicy Bypass -File install.ps1
  SPDX-License-Identifier: MIT
#>
$ErrorActionPreference = 'Stop'

$HostName    = 'io.github.jan_rudert.open_dictation_bridge'
$ExtensionId = 'open-dictation-bridge@jan-rudert.github.io'
$ExeName     = 'dgnria_nmhost_FF.exe'

function Find-DragonHost {
    $found = New-Object System.Collections.Generic.List[string]

    # 1) Dragon's own Firefox registration (most reliable)
    $regKeys = @(
        'HKLM:\SOFTWARE\Mozilla\NativeMessagingHosts\com.nuance.dgnria',
        'HKLM:\SOFTWARE\WOW6432Node\Mozilla\NativeMessagingHosts\com.nuance.dgnria',
        'HKCU:\SOFTWARE\Mozilla\NativeMessagingHosts\com.nuance.dgnria'
    )
    foreach ($k in $regKeys) {
        if (Test-Path $k) {
            $json = (Get-Item $k).GetValue('')
            if ($json -and (Test-Path $json)) {
                $candidate = Join-Path (Split-Path $json -Parent) $ExeName
                if (Test-Path $candidate) { $found.Add($candidate) }
            }
        }
    }

    # 2) Standard install folders (Dragon 15, 16, ... ; Professional, Legal, ...)
    $roots = @(${env:ProgramFiles(x86)}, $env:ProgramFiles) | Where-Object { $_ }
    foreach ($root in $roots) {
        $nuance = Join-Path $root 'Nuance'
        if (Test-Path $nuance) {
            Get-ChildItem $nuance -Directory | Sort-Object Name -Descending | ForEach-Object {
                $candidate = Join-Path $_.FullName "Program\$ExeName"
                if (Test-Path $candidate) { $found.Add($candidate) }
            }
        }
    }
    return $found | Select-Object -Unique
}

$hosts = @(Find-DragonHost)
if ($hosts.Count -eq 0) {
    Write-Host ''
    Write-Host "Dragon's Firefox host ($ExeName) was not found." -ForegroundColor Red
    Write-Host 'Is Dragon NaturallySpeaking installed on this computer?'
    exit 1
}
$exe = $hosts[0]
Write-Host "Dragon host found: $exe"

$targetDir = Join-Path $env:LOCALAPPDATA 'OpenDictationBridge'
New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
$jsonPath = Join-Path $targetDir "$HostName.json"

$exeJson = $exe.Replace('\', '\\')
$manifest = @"
{
  "name": "$HostName",
  "description": "Open Dictation Bridge - connects Firefox to Dragon's browser host",
  "path": "$exeJson",
  "type": "stdio",
  "allowed_extensions": ["$ExtensionId"]
}
"@
# UTF-8 without BOM (Firefox rejects a BOM)
[System.IO.File]::WriteAllText($jsonPath, $manifest, (New-Object System.Text.UTF8Encoding($false)))

$key = "HKCU:\Software\Mozilla\NativeMessagingHosts\$HostName"
New-Item -Path $key -Force | Out-Null
Set-ItemProperty -Path $key -Name '(default)' -Value $jsonPath

Write-Host ''
Write-Host 'Open Dictation Bridge is registered for Firefox.' -ForegroundColor Green
Write-Host "  Manifest: $jsonPath"
Write-Host "  Registry: HKCU\Software\Mozilla\NativeMessagingHosts\$HostName"
Write-Host 'Restart Firefox if it was open.'
