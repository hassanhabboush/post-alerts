<#
  Installs the PC runner:
    1. stores the secrets encrypted with Windows DPAPI (%LOCALAPPDATA%\post-alerts\config.xml)
    2. registers the scheduled task "PostAlerts": a check every N minutes, in the background,
       also on battery, never two at once.

  Usage (secrets are asked for if not given in the PA_* environment variables):
    powershell -ExecutionPolicy Bypass -File pc\install.ps1 -Minutes 2
#>
param(
  [int]$Minutes = 1,   # each run keeps checking every 30 seconds for 55 seconds (see run.ps1)
  [string]$Repo = 'hassanhabboush/post-alerts',
  [string]$CommitterEmail = '108328164+hassanhabboush@users.noreply.github.com'
)
$ErrorActionPreference = 'Stop'

function Get-Secret([string]$envName, [string]$prompt) {
  $v = [Environment]::GetEnvironmentVariable($envName)
  if ($v) { return (ConvertTo-SecureString $v -AsPlainText -Force) }
  return (Read-Host -AsSecureString $prompt)
}

$data = Join-Path $env:LOCALAPPDATA 'post-alerts'
New-Item -ItemType Directory -Force -Path $data | Out-Null

$node = (Get-Command node.exe -ErrorAction Stop).Source
$gh = 'C:\Program Files\GitHub CLI\gh.exe'
if (-not (Test-Path $gh)) { $gh = (Get-Command gh.exe -ErrorAction Stop).Source }

$cfgPath = Join-Path $data 'config.xml'
$old = if (Test-Path $cfgPath) { Import-Clixml -Path $cfgPath } else { $null }
$cfg = [pscustomobject]@{
  TelegramBotToken = Get-Secret 'PA_TELEGRAM_BOT_TOKEN' 'Telegram bot token'
  TelegramChatId   = Get-Secret 'PA_TELEGRAM_CHAT_ID' 'Telegram chat id'
  ProfileUrl       = Get-Secret 'PA_PROFILE_URL' 'Facebook profile link'
  Repo             = $Repo
  CommitterEmail   = $CommitterEmail
  NodePath         = $node
  GhPath           = $gh
}
# Keep the settings added by configure.ps1.
foreach ($name in 'FamilyData', 'CallUsers', 'ChromeProfile', 'NtfyTopic') {
  if ($old -and $old.PSObject.Properties[$name]) { $cfg | Add-Member -NotePropertyName $name -NotePropertyValue $old.$name }
}
$cfg | Export-Clixml -Path $cfgPath

$user = "$env:USERDOMAIN\$env:USERNAME"
$vbs = Join-Path $PSScriptRoot 'run-hidden.vbs'
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wscript.exe" -Argument "`"$vbs`""
$every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $Minutes)
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 9) -Hidden
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'PostAlerts' -Action $action -Trigger @($every, $logon) -Settings $settings `
  -Principal $principal -Description 'Telegram alerts for new Facebook posts (post-alerts)' -Force | Out-Null

Write-Output "Installed: a check every $Minutes minute(s). Logs: $data\logs"
