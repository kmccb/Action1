# Provision a one-time RustDesk remote session on this endpoint.
#
# Dispatched by A1 Mobile through Action1. The values it needs are prepended to
# this file at dispatch time as $A1M* variables (see apps/api/src/sessions/
# scriptRenderer.ts). Run standalone by defining those variables yourself first —
# that is the recommended way to debug a specific endpoint.
#
# Contract with the server:
#   - POST {status, rustdeskId, rustdeskVersion, message} to $A1MCallbackUrl with
#     the session's bearer token.
#   - Also emit one `A1M_RESULT:{json}` line on stdout, which the server reads
#     from Action1 as a fallback when the callback cannot get through.
#   - Always do one or the other, on every path, including failures. A session
#     that reports nothing looks identical to a hung endpoint and costs the
#     operator the full provisioning timeout.
#
# Runs as SYSTEM under the Action1 agent. PowerShell 5.1 compatible.

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$script:Reported = $false
$script:Log = New-Object System.Collections.ArrayList

function Write-Step {
    param([string]$Message)
    $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Message
    [void]$script:Log.Add($line)
    Write-Output $line
}

function Send-Result {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('ready', 'failed')][string]$Status,
        [string]$RustdeskId = $null,
        [string]$RustdeskVersion = $null,
        [string]$Message = $null
    )

    if ($script:Reported) { return }
    $script:Reported = $true

    $payload = @{ status = $Status }
    if ($RustdeskId) { $payload['rustdeskId'] = $RustdeskId }
    if ($RustdeskVersion) { $payload['rustdeskVersion'] = $RustdeskVersion }
    if ($Message) { $payload['message'] = $Message }

    $json = $payload | ConvertTo-Json -Compress

    # stdout marker first: it survives even if the network path to the API is
    # blocked, which is exactly when the fallback matters.
    Write-Output ("A1M_RESULT:" + $json)

    if (-not $A1MCallbackUrl -or -not $A1MCallbackToken) {
        Write-Step 'No callback URL or token supplied; relying on stdout only.'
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

function Assert-RequiredValues {
    foreach ($name in @('A1MSessionId', 'A1MMode', 'A1MRelayHost', 'A1MRelayKey', 'A1MMsiUrl')) {
        $value = Get-Variable -Name $name -ValueOnly -ErrorAction SilentlyContinue
        if ([string]::IsNullOrWhiteSpace($value)) {
            throw "Required value `$$name was not supplied to the script."
        }
    }
    if ($A1MMode -notin @('attended', 'unattended')) {
        throw "Unexpected mode '$A1MMode'."
    }
    if ($A1MMode -eq 'unattended' -and [string]::IsNullOrWhiteSpace($A1MPassword)) {
        throw 'Unattended sessions require a one-time password.'
    }
}

function Get-RustDeskExe {
    $candidates = @(
        (Join-Path $env:ProgramFiles 'RustDesk\rustdesk.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'RustDesk\rustdesk.exe')
    )
    foreach ($path in $candidates) {
        if ($path -and (Test-Path -LiteralPath $path)) { return $path }
    }
    return $null
}

function Install-RustDesk {
    $existing = Get-RustDeskExe
    if ($existing) {
        Write-Step "RustDesk already present at $existing; reusing it."
        return $existing
    }

    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $msi = Join-Path $env:TEMP ("a1m-rustdesk-{0}.msi" -f $A1MSessionId)

    Write-Step "Downloading the RustDesk installer."
    Invoke-WebRequest -Uri $A1MMsiUrl -OutFile $msi -UseBasicParsing -TimeoutSec 300

    if (-not [string]::IsNullOrWhiteSpace($A1MMsiSha256)) {
        $actual = (Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash
        if ($actual -ne $A1MMsiSha256.ToUpperInvariant()) {
            Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
            throw "Installer hash mismatch (expected $A1MMsiSha256, got $actual). Refusing to install."
        }
        Write-Step 'Installer hash verified.'
    } else {
        Write-Step 'No expected hash configured; skipping installer verification.'
    }

    Write-Step 'Installing RustDesk silently.'
    $log = Join-Path $env:TEMP ("a1m-rustdesk-{0}.log" -f $A1MSessionId)
    $process = Start-Process -FilePath 'msiexec.exe' `
        -ArgumentList @('/i', "`"$msi`"", '/qn', '/norestart', '/L*v', "`"$log`"") `
        -Wait -PassThru
    Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue

    if ($process.ExitCode -ne 0 -and $process.ExitCode -ne 3010) {
        throw "msiexec exited with $($process.ExitCode). See $log on the endpoint."
    }

    $exe = Get-RustDeskExe
    if (-not $exe) { throw 'RustDesk installed but rustdesk.exe was not found.' }
    Write-Step "Installed RustDesk at $exe."
    return $exe
}

function Get-ConfigPaths {
    # The service reads LocalService's profile; the interactive tray app reads the
    # logged-on user's. Write both so the settings hold either way.
    $paths = @(
        (Join-Path $env:WinDir 'ServiceProfiles\LocalService\AppData\Roaming\RustDesk\config'),
        (Join-Path $env:APPDATA 'RustDesk\config')
    )
    return $paths | Where-Object { $_ } | Select-Object -Unique
}

function Set-RustDeskConfig {
    # VERIFY (docs/action1-api-notes.md): key names below are RustDesk's documented
    # advanced settings. Confirm against your pinned client version before trusting
    # attended mode to actually require a click.
    $approveMode = if ($A1MMode -eq 'attended') { 'click' } else { 'password' }

    $lines = @(
        "rendezvous_server = '$A1MRelayHost'",
        'nat_type = 1',
        'serial = 0',
        '',
        '[options]',
        "custom-rendezvous-server = '$A1MRelayHost'",
        "relay-server = '$A1MRelayHost'",
        "key = '$A1MRelayKey'",
        "approve-mode = '$approveMode'",
        "verification-method = 'use-permanent-password'",
        # Session-scoped install: no unsolicited outbound update checks.
        "enable-check-update = 'N'"
    )
    $content = ($lines -join "`r`n") + "`r`n"

    foreach ($dir in Get-ConfigPaths) {
        try {
            if (-not (Test-Path -LiteralPath $dir)) {
                New-Item -ItemType Directory -Path $dir -Force | Out-Null
            }
            $file = Join-Path $dir 'RustDesk2.toml'
            Set-Content -LiteralPath $file -Value $content -Encoding UTF8 -Force
            Write-Step "Wrote configuration to $file."
        } catch {
            Write-Step ("Could not write configuration to {0}: {1}" -f $dir, $_.Exception.Message)
        }
    }
}

function Restart-RustDeskService {
    $service = Get-Service -Name 'RustDesk' -ErrorAction SilentlyContinue
    if (-not $service) {
        Write-Step 'RustDesk service not registered; starting it via the installer service switch.'
        & $script:Exe '--install-service' | Out-Null
        Start-Sleep -Seconds 5
        $service = Get-Service -Name 'RustDesk' -ErrorAction SilentlyContinue
        if (-not $service) { throw 'RustDesk service could not be registered.' }
    }

    if ($service.Status -eq 'Running') {
        Restart-Service -Name 'RustDesk' -Force -ErrorAction Stop
    } else {
        Start-Service -Name 'RustDesk' -ErrorAction Stop
    }
    Write-Step 'RustDesk service running.'
}

function Set-SessionPassword {
    if ($A1MMode -ne 'unattended') {
        Write-Step 'Attended session: no password set, the local user must accept the connection.'
        return
    }
    # VERIFY: --password is the documented way to set the permanent password.
    & $script:Exe '--password' $A1MPassword | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Setting the session password failed (exit $LASTEXITCODE)."
    }
    Write-Step 'One-time session password set.'
}

function Get-RustDeskId {
    for ($attempt = 1; $attempt -le 10; $attempt++) {
        try {
            $raw = (& $script:Exe '--get-id' 2>&1 | Out-String).Trim()
            $match = [regex]::Match($raw, '\d{6,16}')
            if ($match.Success) { return $match.Value }
            Write-Step ("Attempt {0}: no ID yet." -f $attempt)
        } catch {
            Write-Step ("Attempt {0} to read the ID failed: {1}" -f $attempt, $_.Exception.Message)
        }
        Start-Sleep -Seconds 3
    }
    throw 'RustDesk did not report an ID; it may not have reached the relay.'
}

function Get-RustDeskVersion {
    try {
        return (Get-Item -LiteralPath $script:Exe).VersionInfo.FileVersion
    } catch {
        return $null
    }
}

# --- main --------------------------------------------------------------------

try {
    Assert-RequiredValues
    Write-Step "Provisioning session $A1MSessionId ($A1MMode) on $env:COMPUTERNAME."

    $script:Exe = Install-RustDesk
    Set-RustDeskConfig
    Restart-RustDeskService
    Set-SessionPassword

    $id = Get-RustDeskId
    Write-Step "RustDesk ID is $id."

    Send-Result -Status 'ready' -RustdeskId $id -RustdeskVersion (Get-RustDeskVersion) `
        -Message 'Ready for connection.'
    exit 0
} catch {
    $reason = $_.Exception.Message
    Write-Step ("Provisioning failed: {0}" -f $reason)
    Send-Result -Status 'failed' -Message $reason
    # Non-zero so the failure is visible in the Action1 console too, but the
    # server acts on the report above rather than the exit code.
    exit 1
}
