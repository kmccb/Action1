# Remove the RustDesk session component from this endpoint.
#
# Dispatched by A1 Mobile through Action1 when a session ends, when it fails, when
# the reaper expires it, and again on the daily orphan sweep. It therefore has to
# be safe to run when RustDesk is absent, half-installed, or already removed.
#
# Reports {status, verifiedRemoved, message} where status is:
#   clean    nothing RustDesk-related remains
#   partial  uninstalled, but some files or settings could not be removed
#   failed   RustDesk is still installed
#
# Runs as SYSTEM under the Action1 agent. PowerShell 5.1 compatible.

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$script:Reported = $false
$script:Problems = New-Object System.Collections.ArrayList

function Write-Step {
    param([string]$Message)
    Write-Output ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Message)
}

function Add-Problem {
    param([string]$Message)
    [void]$script:Problems.Add($Message)
    Write-Step "Problem: $Message"
}

function Send-Result {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('clean', 'partial', 'failed')][string]$Status,
        [bool]$VerifiedRemoved = $false,
        [string]$Message = $null
    )

    if ($script:Reported) { return }
    $script:Reported = $true

    $payload = @{ status = $Status; verifiedRemoved = $VerifiedRemoved }
    if ($Message) { $payload['message'] = $Message }
    $json = $payload | ConvertTo-Json -Compress

    Write-Output ("A1M_RESULT:" + $json)

    if (-not $A1MCallbackUrl -or -not $A1MCallbackToken) {
        Write-Step 'No callback configured; relying on stdout only.'
        return
    }

    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            Invoke-RestMethod -Uri $A1MCallbackUrl -Method Post -Body $json `
                -ContentType 'application/json' `
                -Headers @{ Authorization = "Bearer $A1MCallbackToken" } `
                -TimeoutSec 20 | Out-Null
            Write-Step "Reported '$Status' to the server."
            return
        } catch {
            Write-Step ("Callback attempt {0} failed: {1}" -f $attempt, $_.Exception.Message)
            if ($attempt -lt 3) { Start-Sleep -Seconds (2 * $attempt) }
        }
    }
    Write-Step 'All callback attempts failed; the server will fall back to stdout.'
}

function Stop-RustDeskProcesses {
    $service = Get-Service -Name 'RustDesk' -ErrorAction SilentlyContinue
    if ($service) {
        try {
            Stop-Service -Name 'RustDesk' -Force -ErrorAction Stop
            Write-Step 'Stopped the RustDesk service.'
        } catch {
            Add-Problem ("could not stop the service: {0}" -f $_.Exception.Message)
        }
    }

    Get-Process -Name 'rustdesk' -ErrorAction SilentlyContinue | ForEach-Object {
        try {
            Stop-Process -Id $_.Id -Force -ErrorAction Stop
        } catch {
            Add-Problem ("could not stop process {0}: {1}" -f $_.Id, $_.Exception.Message)
        }
    }
}

function Get-RustDeskUninstallEntries {
    $roots = @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
    )
    $found = @()
    foreach ($root in $roots) {
        if (-not (Test-Path -LiteralPath $root)) { continue }
        Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue | ForEach-Object {
            $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
            if ($props -and $props.DisplayName -like '*RustDesk*') {
                $found += [pscustomobject]@{
                    DisplayName     = $props.DisplayName
                    ProductCode     = $_.PSChildName
                    UninstallString = $props.UninstallString
                }
            }
        }
    }
    return $found
}

function Uninstall-RustDesk {
    $entries = Get-RustDeskUninstallEntries
    if (-not $entries -or $entries.Count -eq 0) {
        Write-Step 'No RustDesk uninstall entry found.'
        return
    }

    foreach ($entry in $entries) {
        Write-Step ("Uninstalling {0} ({1})." -f $entry.DisplayName, $entry.ProductCode)
        try {
            if ($entry.ProductCode -match '^\{[0-9A-Fa-f-]{36}\}$') {
                $process = Start-Process -FilePath 'msiexec.exe' `
                    -ArgumentList @('/x', $entry.ProductCode, '/qn', '/norestart') -Wait -PassThru
                if ($process.ExitCode -ne 0 -and $process.ExitCode -ne 3010 -and $process.ExitCode -ne 1605) {
                    Add-Problem ("msiexec /x exited with {0}" -f $process.ExitCode)
                }
            } elseif ($entry.UninstallString) {
                # Non-MSI install (e.g. the .exe installer): use its own switch.
                $exe = ($entry.UninstallString -replace '"', '').Trim()
                Start-Process -FilePath $exe -ArgumentList '--silent-uninstall' -Wait | Out-Null
            }
        } catch {
            Add-Problem ("uninstall failed: {0}" -f $_.Exception.Message)
        }
    }
}

function Remove-RustDeskRemnants {
    $dirs = @(
        (Join-Path $env:ProgramFiles 'RustDesk'),
        (Join-Path ${env:ProgramFiles(x86)} 'RustDesk'),
        (Join-Path $env:WinDir 'ServiceProfiles\LocalService\AppData\Roaming\RustDesk'),
        (Join-Path $env:ProgramData 'RustDesk'),
        (Join-Path $env:APPDATA 'RustDesk')
    )

    # Per-user config for every profile, not just the one this script runs as:
    # leaving a stale relay + password behind is the whole thing we're avoiding.
    $usersRoot = Join-Path $env:SystemDrive 'Users'
    if (Test-Path -LiteralPath $usersRoot) {
        Get-ChildItem -LiteralPath $usersRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
            $dirs += (Join-Path $_.FullName 'AppData\Roaming\RustDesk')
        }
    }

    foreach ($dir in ($dirs | Where-Object { $_ } | Select-Object -Unique)) {
        if (-not (Test-Path -LiteralPath $dir)) { continue }
        try {
            Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction Stop
            Write-Step "Removed $dir."
        } catch {
            Add-Problem ("could not remove {0}: {1}" -f $dir, $_.Exception.Message)
        }
    }

    Get-ChildItem -LiteralPath $env:TEMP -Filter 'a1m-rustdesk-*' -ErrorAction SilentlyContinue |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -Recurse -ErrorAction SilentlyContinue }
}

function Test-RustDeskGone {
    $exePaths = @(
        (Join-Path $env:ProgramFiles 'RustDesk\rustdesk.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'RustDesk\rustdesk.exe')
    )
    foreach ($path in $exePaths) {
        if ($path -and (Test-Path -LiteralPath $path)) {
            Add-Problem "rustdesk.exe still present at $path"
            return $false
        }
    }
    if (Get-Service -Name 'RustDesk' -ErrorAction SilentlyContinue) {
        Add-Problem 'the RustDesk service is still registered'
        return $false
    }
    $entries = Get-RustDeskUninstallEntries
    if ($entries -and $entries.Count -gt 0) {
        Add-Problem 'a RustDesk uninstall entry still exists'
        return $false
    }
    return $true
}

# --- main --------------------------------------------------------------------

try {
    Write-Step "Cleaning up session $A1MSessionId on $env:COMPUTERNAME."

    Stop-RustDeskProcesses
    Uninstall-RustDesk
    # The service can take a moment to deregister after msiexec returns.
    Start-Sleep -Seconds 3
    Remove-RustDeskRemnants

    $gone = Test-RustDeskGone
    if ($gone) {
        Send-Result -Status 'clean' -VerifiedRemoved $true -Message 'RustDesk fully removed.'
        exit 0
    }

    $stillInstalled = $script:Problems | Where-Object {
        $_ -like '*rustdesk.exe still present*' -or $_ -like '*service is still registered*'
    }
    if ($stillInstalled) {
        Send-Result -Status 'failed' -VerifiedRemoved $false `
            -Message ("Still installed: " + ($script:Problems -join '; '))
        exit 1
    }

    Send-Result -Status 'partial' -VerifiedRemoved $false `
        -Message ("Uninstalled with leftovers: " + ($script:Problems -join '; '))
    exit 0
} catch {
    $reason = $_.Exception.Message
    Write-Step ("Cleanup failed: {0}" -f $reason)
    Send-Result -Status 'failed' -VerifiedRemoved $false -Message $reason
    exit 1
}
