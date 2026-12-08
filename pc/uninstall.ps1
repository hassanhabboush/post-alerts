# Removes the PC runner: the scheduled task and its local data (secrets, browser cache, logs).
Unregister-ScheduledTask -TaskName 'PostAlerts' -Confirm:$false -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force -Path (Join-Path $env:LOCALAPPDATA 'post-alerts') -ErrorAction SilentlyContinue
Write-Output 'Removed.'
