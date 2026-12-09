# One check from this PC. Task Scheduler starts it every few minutes (see install.ps1).
# Secrets come from a file encrypted with Windows DPAPI: only this Windows user on this PC can read it.
# Logs: %LOCALAPPDATA%\post-alerts\logs (kept 7 days, never contain post text or secrets).

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$data = Join-Path $env:LOCALAPPDATA 'post-alerts'
$logDir = Join-Path $data 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir ('{0:yyyy-MM-dd}.log' -f (Get-Date))

function Write-RunLog([string]$text) { Add-Content -Path $log -Value "$(Get-Date -Format s) $text" -Encoding UTF8 }
function ConvertTo-Plain($secure) { [System.Net.NetworkCredential]::new('', $secure).Password }

try {
  Get-ChildItem $logDir -Filter *.log | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-7) } |
    Remove-Item -Force -ErrorAction SilentlyContinue

  $cfg = Import-Clixml -Path (Join-Path $data 'config.xml')
  $token = & $cfg.GhPath auth token 2>$null
  if (-not $token) { throw 'GitHub CLI is not logged in' }

  $env:TELEGRAM_BOT_TOKEN = ConvertTo-Plain $cfg.TelegramBotToken
  $env:TELEGRAM_CHAT_ID   = ConvertTo-Plain $cfg.TelegramChatId
  $env:PROFILE_URL        = ConvertTo-Plain $cfg.ProfileUrl
  $env:GITHUB_TOKEN       = "$token".Trim()
  $env:STATE_REPO         = $cfg.Repo
  $env:COMMITTER_EMAIL    = $cfg.CommitterEmail
  $env:RUNNER             = 'pc'
  $env:FULL_VIEW          = '1'
  $env:ALERTS             = '0'
  $env:BROWSER_CHANNEL    = 'msedge'
  $env:LOCAL_DIR          = $data
  $env:GOOGLE_PROFILE     = Join-Path $data 'google'   # signed in once with pc\google-login.ps1
  if ($cfg.PSObject.Properties['FamilyData']) { $env:FAMILY_DATA = ConvertTo-Plain $cfg.FamilyData }
  if ($cfg.PSObject.Properties['CallUsers'])  { $env:CALL_USERS  = ConvertTo-Plain $cfg.CallUsers }

  $script = Join-Path $root 'src\monitor.js'
  $out = & cmd.exe /d /c "`"$($cfg.NodePath)`" `"$script`" 2>&1"
  if ($out) { Add-Content -Path $log -Value $out -Encoding UTF8 }
} catch {
  Write-RunLog "launcher error: $($_.Exception.Message)"
}
