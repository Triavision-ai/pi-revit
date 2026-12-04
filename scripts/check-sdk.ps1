#Requires -Version 5.1

# Returns the SDK version `dotnet --version` selects for the given executable, or $null.
# Windows PowerShell 5.1 turns native stderr into errors under Stop, so failures are swallowed:
# a runtime-only install or an unresolved global.json must read as "no usable SDK".
# This is the first call into a freshly unpacked SDK, so the first-run defaults are in effect for
# this one call; the three variables are put back exactly afterwards (no side effects).
function Get-PiRevitDotnetVersion {
    param([string]$Executable)
    # A stderr line with exit code 0 (a warning) must not become a terminating error when the
    # caller runs under Stop; the exit code and the version pattern decide usability.
    $ErrorActionPreference = 'Continue'
    $names = @('DOTNET_NOLOGO', 'DOTNET_GENERATE_ASPNET_CERTIFICATE', 'DOTNET_ADD_GLOBAL_TOOLS_TO_PATH')
    $saved = @{}
    foreach ($name in $names) { $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
    try {
        Set-PiRevitDotnetDefaults
        $output = @(& $Executable --version 2>&1)
        if ($LASTEXITCODE -eq 0) {
            foreach ($line in $output) {
                if ("$line".Trim() -match '^(\d+)\.\d+\.\d+(?:-[\w.-]+)?$') { return "$line".Trim() }
            }
        }
    }
    catch { }
    finally {
        foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
    }
    return $null
}

# Chooses the add-in target framework from what the installed Revit actually runs on. Revit
# writes RevitAPI.runtimeconfig.json next to RevitAPI.dll; its "tfm" (net8.0, net10.0, optionally
# with a -windows suffix) is the .NET version the Revit runs on. Revit 2025/2026 were released on
# .NET 8, 2027 on .NET 10, and an update can move a Revit to .NET 10.
# Returns an object and prints nothing (the caller decides what to say):
#   Basis     'file'     the file was read          'year'    no file, the Revit year decides
#             'assumed'  the file exists but cannot be understood; the year decides
#   Major     the .NET major (from the file, or from the year)
#   Supported $true for 8 and 10; Tfm is then net8.0-windows / net10.0-windows, else $null
#   File      the runtimeconfig path
# Never throws.
function Get-PiRevitTargetFramework {
    param([string]$RevitFolder, [int]$Year)

    $yearMajor = if ($Year -ge 2027) { 10 } else { 8 }
    $file = $null
    $present = $false
    $tfm = $null
    try {
        $file = Join-Path $RevitFolder 'RevitAPI.runtimeconfig.json'
        if (Test-Path -LiteralPath $file -PathType Leaf -ErrorAction Stop) {
            $present = $true
            $json = Get-Content -LiteralPath $file -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
            $tfm = "$($json.runtimeOptions.tfm)"
        }
    }
    catch { $tfm = $null }

    $major = $yearMajor
    $basis = 'year'
    if ($present) {
        if ($tfm -and $tfm -match '^net(\d+)\.\d+(?:-windows[\d.]*)?$') {
            $major = [int]$matches[1]
            $basis = 'file'
        }
        else { $basis = 'assumed' }
    }

    $supported = ($major -eq 8 -or $major -eq 10)
    return [pscustomobject]@{
        Basis     = $basis
        Major     = $major
        Supported = $supported
        Tfm       = $(if ($supported) { "net$major.0-windows" } else { $null })
        File      = $file
    }
}

# First runs of a freshly unpacked SDK print a welcome banner, create an HTTPS development
# certificate in the user's certificate store and add a tools folder to the user's PATH; the
# add-in build needs none of that. Values the user already set are kept.
function Set-PiRevitDotnetDefaults {
    if (-not $env:DOTNET_NOLOGO) { $env:DOTNET_NOLOGO = '1' }
    if (-not $env:DOTNET_GENERATE_ASPNET_CERTIFICATE) { $env:DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false' }
    if (-not $env:DOTNET_ADD_GLOBAL_TOOLS_TO_PATH) { $env:DOTNET_ADD_GLOBAL_TOOLS_TO_PATH = 'false' }
}

# Snapshot and restore of every environment variable the helpers above and below change, so a
# script run in someone's PowerShell session leaves it as it found it (including "was not set").
function Get-PiRevitDotnetEnvironmentNames {
    'PATH', 'DOTNET_ROOT', 'DOTNET_NOLOGO', 'DOTNET_GENERATE_ASPNET_CERTIFICATE', 'DOTNET_ADD_GLOBAL_TOOLS_TO_PATH'
}

function Save-PiRevitDotnetEnvironment {
    $snapshot = @{}
    foreach ($name in (Get-PiRevitDotnetEnvironmentNames)) {
        $snapshot[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
    }
    return $snapshot
}

function Restore-PiRevitDotnetEnvironment {
    param($Snapshot)
    if (-not $Snapshot) { return }
    foreach ($name in (Get-PiRevitDotnetEnvironmentNames)) {
        [Environment]::SetEnvironmentVariable($name, $Snapshot[$name], 'Process')
    }
}

# Finds the best usable dotnet: the one on PATH if it is new enough (an SDK that already works is
# never replaced), else an SDK unpacked in a per-user folder, which needs no administrator rights.
# The system-wide dotnet comes first on PATH, so an older system SDK would otherwise always win.
# No side effects: nothing in the environment is changed.
function Resolve-PiRevitDotnet {
    param([int]$RequiredMajor)

    $pathFolder = $null
    $pathVersion = $null
    $pathCommand = Get-Command dotnet -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pathCommand) {
        $pathFolder = Split-Path -Parent $pathCommand.Source
        $version = Get-PiRevitDotnetVersion -Executable $pathCommand.Source
        $pathVersion = $version
        if ($version -and [int]($version -split '\.')[0] -ge $RequiredMajor) {
            return [pscustomobject]@{ Path = $pathCommand.Source; Version = $version; Major = [int]($version -split '\.')[0]; Source = 'PATH'; PathVersion = $pathVersion }
        }
    }

    # One bad value (a missing drive, characters a path cannot hold) must not hide a good SDK in
    # another folder, so each candidate is built and probed on its own.
    $builders = @(
        { $env:DOTNET_ROOT },
        { Join-Path $env:LOCALAPPDATA 'Microsoft\dotnet' -ErrorAction Stop },
        { Join-Path $env:USERPROFILE '.dotnet' -ErrorAction Stop }
    )
    $seen = @{}
    if ($pathFolder) { $seen[$pathFolder.TrimEnd('\').ToLowerInvariant()] = $true }
    foreach ($build in $builders) {
        try {
            $folder = "$(& $build)"
            if (-not $folder) { continue }
            # A folder with ';' cannot be put on PATH safely.
            if ($folder.Contains(';')) { continue }
            $key = $folder.TrimEnd('\').ToLowerInvariant()
            if ($seen.ContainsKey($key)) { continue }
            $seen[$key] = $true
            if (-not (Test-Path -LiteralPath $folder -PathType Container -ErrorAction Stop)) { continue }
            # Literal paths: Get-Command would read [ ] in a folder name as a wildcard.
            $executable = Join-Path $folder 'dotnet.exe' -ErrorAction Stop
            if (-not (Test-Path -LiteralPath $executable -PathType Leaf -ErrorAction Stop)) { continue }
            $version = Get-PiRevitDotnetVersion -Executable $executable
            if ($version -and [int]($version -split '\.')[0] -ge $RequiredMajor) {
                return [pscustomobject]@{ Path = $executable; Version = $version; Major = [int]($version -split '\.')[0]; Source = $folder; PathVersion = $pathVersion }
            }
        }
        catch { continue }
    }
    return $null
}

# Prints which SDK is used and why, for a resolved SDK that is not the one on PATH.
function Write-PiRevitDotnetNotice {
    param($Resolved)
    if (-not $Resolved -or $Resolved.Source -eq 'PATH') { return }
    if ($Resolved.PathVersion) { $reason = "the .NET SDK on PATH is $($Resolved.PathVersion)" }
    else { $reason = 'no usable .NET SDK on PATH' }
    Write-Host "Using the .NET $($Resolved.Version) SDK in $($Resolved.Source) ($reason)."
}

# Makes the resolved SDK current for this process (PATH and DOTNET_ROOT). Callers that run in
# someone's own session must snapshot the environment first and restore it afterwards.
# Idempotent: a second call finds the per-user dotnet already first on PATH, so it resolves as
# 'PATH' and prints nothing.
function Use-PiRevitDotnet {
    param([int]$RequiredMajor, [switch]$Quiet)

    $resolved = Resolve-PiRevitDotnet -RequiredMajor $RequiredMajor
    if ($resolved -and $resolved.Source -ne 'PATH') {
        $folder = $resolved.Source
        $env:PATH = "$folder;$env:PATH"
        $env:DOTNET_ROOT = $folder
        if (-not $Quiet) { Write-PiRevitDotnetNotice -Resolved $resolved }
    }
    return $resolved
}

# The "install the SDK" help text. Changes nothing in the environment.
function Write-PiRevitSdkHelp {
    param(
        [int]$RequiredMajor,
        [string]$Context = 'Revit bridge build',
        [switch]$OfferDownload
    )

    # Report the version the PATH dotnet selects (global.json or PATH can pick an older SDK).
    $selectedVersion = $null
    $pathCommand = Get-Command dotnet -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pathCommand) { $selectedVersion = Get-PiRevitDotnetVersion -Executable $pathCommand.Source }

    $downloadUrl = "https://dotnet.microsoft.com/en-us/download/dotnet/$RequiredMajor.0"
    Write-Host "`npi-revit prerequisite check: $Context" -ForegroundColor Yellow
    Write-Host "Building this add-in requires the .NET $RequiredMajor SDK or a newer compatible SDK."
    if ($selectedVersion) {
        Write-Host "Your build tools currently use .NET SDK $selectedVersion."
    }
    else {
        Write-Host 'No usable .NET SDK could be selected in this terminal.'
    }
    Write-Host 'Revit can run normally with its runtime; compiling the pi-revit add-in also needs the SDK.'
    Write-Host "Install the .NET $RequiredMajor SDK for Windows x64 (choose SDK, not Runtime)."
    Write-Host 'You can keep your existing .NET versions installed.'
    Write-Host "No administrator rights? Download the SDK as a zip instead (same page, 'Binaries' column, x64) and unpack it to %LOCALAPPDATA%\Microsoft\dotnet."
    Write-Host 'dotnet.exe must be directly in that folder, not in a sub-folder.'
    Write-Host 'pi-revit finds an SDK there, in %USERPROFILE%\.dotnet, or in the folder named by DOTNET_ROOT.'
    Write-Host "Download: $downloadUrl"
    Write-Host 'Then reopen PowerShell and rerun your install or build command.'
    Write-Host 'If the SDK is already installed, check dotnet --list-sdks, PATH, and any global.json selecting an older SDK.'

    if ($OfferDownload -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
        try {
            $answer = Read-Host 'Open the SDK download page now? [y/N]'
            if ($answer -match '^(?i:y|yes)$') { Start-Process $downloadUrl | Out-Null }
        }
        catch {
            Write-Host "Open the download link above in your browser."
        }
    }
}

function Test-PiRevitSdk {
    param(
        [string[]]$TargetFrameworks,
        [string]$Context = 'Revit bridge build',
        [switch]$OfferDownload,
        [switch]$Quiet
    )

    # Check the SDK selected in the build's working directory, not just installed
    # SDKs: global.json or PATH can still select an older SDK.
    $requiredMajor = 0
    foreach ($framework in $TargetFrameworks) {
        if ($framework -notmatch '^net(\d+)\.') {
            throw "Cannot determine the required .NET SDK for '$framework'."
        }
        $requiredMajor = [Math]::Max($requiredMajor, [int]$matches[1])
    }
    if ($requiredMajor -eq 0) { throw 'No target frameworks were supplied for the SDK check.' }

    # Switches this process to the per-user SDK when needed (build.ps1 restores the environment).
    $resolved = Use-PiRevitDotnet -RequiredMajor $requiredMajor -Quiet:$Quiet
    if ($resolved -and $resolved.Major -ge $requiredMajor) { return $true }

    Write-PiRevitSdkHelp -RequiredMajor $requiredMajor -Context $Context -OfferDownload:$OfferDownload
    return $false
}
