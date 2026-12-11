<#
  Adds the registration-link settings to the encrypted PC config (Windows DPAPI), keeping the rest:
    -FamilyFile  a UTF-8 JSON file with the family data (see README); delete it afterwards
    -CallUsers   Telegram usernames CallMeBot may call, comma separated (e.g. @name1,@name2)
    -ChromeProfile  the Chrome profile folder registration links open in (e.g. "Profile 94");
                    see chrome://version > Profile Path

  Usage:
    powershell -ExecutionPolicy Bypass -File pc\configure.ps1 -FamilyFile C:\path\family.json -CallUsers @name
#>
param(
  [string]$FamilyFile,
  [string]$CallUsers,
  [string]$ChromeProfile,
  [string]$NtfyTopic   # secret ntfy topic for loud phone alerts (from the NTFY_TOPIC env var if empty)
)
if (-not $NtfyTopic) { $NtfyTopic = $env:PA_NTFY_TOPIC }
$ErrorActionPreference = 'Stop'

$path = Join-Path $env:LOCALAPPDATA 'post-alerts\config.xml'
$cfg = Import-Clixml -Path $path

if ($FamilyFile) {
  $json = [IO.File]::ReadAllText($FamilyFile, [Text.Encoding]::UTF8)
  $null = $json | ConvertFrom-Json   # must be valid JSON
  $cfg | Add-Member -NotePropertyName FamilyData -NotePropertyValue (ConvertTo-SecureString $json -AsPlainText -Force) -Force
}
if ($CallUsers) {
  $cfg | Add-Member -NotePropertyName CallUsers -NotePropertyValue (ConvertTo-SecureString $CallUsers -AsPlainText -Force) -Force
}
if ($NtfyTopic) {
  $cfg | Add-Member -NotePropertyName NtfyTopic -NotePropertyValue (ConvertTo-SecureString $NtfyTopic -AsPlainText -Force) -Force
}
if ($ChromeProfile) {
  $cfg | Add-Member -NotePropertyName ChromeProfile -NotePropertyValue $ChromeProfile -Force
}
$cfg | Export-Clixml -Path $path
Write-Output 'Saved (encrypted for this Windows user).'
