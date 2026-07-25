# Clear the DNS resolver cache.
$ErrorActionPreference = 'Stop'
ipconfig /flushdns
Write-Output "DNS cache flushed on $env:COMPUTERNAME."
