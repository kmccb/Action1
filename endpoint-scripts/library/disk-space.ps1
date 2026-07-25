# Report free space on each fixed drive.
$ErrorActionPreference = 'Stop'
Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType = 3' | ForEach-Object {
    $freeGb  = [math]::Round($_.FreeSpace / 1GB, 1)
    $totalGb = [math]::Round($_.Size / 1GB, 1)
    $percent = if ($_.Size -gt 0) { [math]::Round(($_.FreeSpace / $_.Size) * 100) } else { 0 }
    Write-Output ("{0} {1} GB free of {2} GB ({3}%)" -f $_.DeviceID, $freeGb, $totalGb, $percent)
}
