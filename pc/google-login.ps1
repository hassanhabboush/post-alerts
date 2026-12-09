<#
  Opens Edge with the bot's own browser profile so you can sign in to Google once.
  The bot uses it only to READ registration forms that require a Google account; it never submits.
  Sign in, then close the window (the bot cannot use the profile while it is open).
#>
$dir = Join-Path $env:LOCALAPPDATA 'post-alerts\google'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$edge = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe').'(default)'
Start-Process -FilePath $edge -ArgumentList @("--user-data-dir=`"$dir`"", '--no-first-run', 'https://accounts.google.com/')
