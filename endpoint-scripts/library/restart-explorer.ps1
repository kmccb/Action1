# Restart the Explorer shell. Visible to the logged-on user.
$ErrorActionPreference = 'Stop'
$running = Get-Process -Name explorer -ErrorAction SilentlyContinue
if (-not $running) {
    Write-Output "Explorer was not running on $env:COMPUTERNAME; nothing to restart."
    return
}
Stop-Process -Name explorer -Force
# Windows relaunches the shell for interactive sessions on its own; give it a moment.
Start-Sleep -Seconds 3
if (Get-Process -Name explorer -ErrorAction SilentlyContinue) {
    Write-Output "Explorer restarted on $env:COMPUTERNAME."
} else {
    Write-Output "Explorer was stopped on $env:COMPUTERNAME but has not relaunched; the user may need to sign out and back in."
}
