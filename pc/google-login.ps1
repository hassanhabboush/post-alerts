<#
  Opens Chrome with the bot's own profile so you can sign in to Google once.
  The bot uses it only to READ registration forms that require a Google account; it never submits.
  Sign in, then close the window (the bot cannot use the profile while it is open).

  Usage:  powershell -ExecutionPolicy Bypass -File pc\google-login.ps1 [-Email you@gmail.com]
#>
param([string]$Email)
$dir = Join-Path $env:LOCALAPPDATA 'post-alerts\chrome-google'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$chrome = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe' -ErrorAction SilentlyContinue).'(default)'
if (-not $chrome) { $chrome = (Get-ItemProperty 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe').'(default)' }
$url = 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fdocs.google.com%2Fforms%2F'
if ($Email) { $url += '&Email=' + [uri]::EscapeDataString($Email) }
Start-Process -FilePath $chrome -ArgumentList @("--user-data-dir=`"$dir`"", '--no-first-run', '--no-default-browser-check', $url)
