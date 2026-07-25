# Reapply group policy without rebooting.
$ErrorActionPreference = 'Stop'
& gpupdate.exe /force /wait:120
Write-Output "Group policy refresh requested on $env:COMPUTERNAME (exit $LASTEXITCODE)."
