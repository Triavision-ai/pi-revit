#Requires -Version 5.1
<#
Builds and deploys the Revit bridge add-in.

By default it auto-detects every supported Revit installed under %ProgramFiles%\Autodesk and
deploys to each one. The target framework follows the .NET version the installed Revit reports (the
"tfm" in RevitAPI.runtimeconfig.json next to RevitAPI.dll: net8.0 or net10.0; .NET 8 for Revit
2025/2026 as released, .NET 10 for Revit 2027, and an update can move a Revit to .NET 10). Only when
that file is missing or unusable does the year decide (2027 and later -> net10.0-windows, else
net8.0-windows). A Revit that reports another .NET version is skipped with a message.
Each Revit's add-in is built on its own, against that Revit's own RevitAPI.dll, and deployed right
after; a failed build for one Revit is reported and does not stop the others (the script then
exits with code 1). Pass -RevitVersion to target a single version explicitly (with -RevitApiPath
when it is not in the default location).

-SkipBuild deploys the existing build output, but only when a record next to it
(bin\<configuration>\<framework>.revit-api.txt, written by every build) says it was compiled against
that Revit's folder; the output folder is shared by all Revits on a framework and holds whatever was
built last. Output compiled against another Revit is not deployed.

The check phase picks, per framework, an SDK that can build it (the one on PATH, else a per-user
SDK) without changing any environment variable; build.ps1 does the switching for its own build.

Layout after deploy (per version):
  %APPDATA%\Autodesk\Revit\Addins\<version>\RevitBridge.addin
  %APPDATA%\Autodesk\Revit\Addins\<version>\RevitBridge\  (RevitBridge.dll + the full
    build output, including compiler\: the script compiler for execute_csharp and its
    Roslyn/Microsoft.CodeAnalysis dependencies, loaded in a private context)

Usage:
  scripts\deploy.ps1                                              # auto-detect + deploy to all installed
  scripts\deploy.ps1 -RevitVersion 2026
  scripts\deploy.ps1 -RevitVersion 2027 -RevitApiPath "D:\Autodesk\Revit 2027"
  scripts\deploy.ps1 -SkipBuild
  scripts\deploy.ps1 -CheckOnly                                 # check prerequisites without installing
#>
param(
    [string]$RevitVersion = '',
    [string]$Configuration = 'Release',
    [string]$RevitApiPath = '',
    [switch]$SkipBuild,
    [switch]$CheckOnly,
    [switch]$OfferDownload
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'check-sdk.ps1')   # only defines functions

# Versions below 2025 run on .NET Framework and are not supported by this add-in. The target
# framework of a supported Revit comes from its own installation (Get-PiRevitTargetFramework).
$MinSupported = 2025
function Get-DotnetMajor([string]$tfm) { [int]($tfm -replace '^net(\d+)\..*$', '$1') }

# One target: { Version; Path; Tfm; Major; Supported; Basis; File }.
function New-Target([int]$version, [string]$path) {
    $fw = Get-PiRevitTargetFramework -RevitFolder $path -Year $version
    [pscustomobject]@{ Version = $version; Path = $path; Tfm = $fw.Tfm; Major = $fw.Major; Supported = $fw.Supported; Basis = $fw.Basis; File = $fw.File }
}

# "2025 (.NET 10)", "2026 (.NET 8, assumed from the year)", "2028 (.NET 12, not supported)".
function Get-TargetLabel($t) {
    if (-not $t.Supported) { return "$($t.Version) (.NET $($t.Major), not supported)" }
    if ($t.Basis -eq 'assumed') { return "$($t.Version) (.NET $($t.Major), assumed from the year)" }
    return "$($t.Version) (.NET $($t.Major))"
}

# Resolve the targets to deploy.
$targets = @()
if ($RevitVersion) {
    $v = [int]$RevitVersion
    $path = if ($RevitApiPath) { $RevitApiPath } else { Join-Path $env:ProgramFiles "Autodesk\Revit $v" }
    if (-not (Test-Path -LiteralPath (Join-Path $path 'RevitAPI.dll'))) {
        throw "RevitAPI.dll not found in '$path'. Pass -RevitApiPath with your Revit $v install folder."
    }
    $targets += New-Target $v $path
}
else {
    # Auto-detect: scan %ProgramFiles%\Autodesk for "Revit <year>" folders that hold a RevitAPI.dll.
    $autodesk = Join-Path $env:ProgramFiles 'Autodesk'
    if (Test-Path -LiteralPath $autodesk) {
        Get-ChildItem -LiteralPath $autodesk -Directory -Filter 'Revit 20*' -ErrorAction SilentlyContinue |
            ForEach-Object {
                if (($_.Name -match '(\d{4})') -and (Test-Path -LiteralPath (Join-Path $_.FullName 'RevitAPI.dll'))) {
                    $v = [int]$matches[1]
                    if ($v -ge $MinSupported) {
                        $targets += New-Target $v $_.FullName
                    }
                    else {
                        Write-Warning "Skipping Revit $v (only 2025+ is supported by this add-in)."
                    }
                }
            }
    }
    if (-not $targets) {
        throw "No supported Revit (2025+) found under '$autodesk'. Install Revit, or pass -RevitVersion and -RevitApiPath for a non-default location."
    }
    $targets = @($targets | Sort-Object Version)
    Write-Host ('Detected Revit: ' + (($targets | ForEach-Object { Get-TargetLabel $_ }) -join ', ')) -ForegroundColor Cyan
}

foreach ($t in @($targets | Where-Object { $_.Basis -eq 'assumed' })) {
    Write-Warning "Revit $($t.Version): the .NET version could not be read from '$($t.File)'; assuming .NET $($t.Major) from the Revit year."
}

# A Revit that reports a .NET version this add-in does not target is never built with a guessed
# framework: skipped in auto-detect mode, an error when it was asked for by -RevitVersion.
$unsupported = @($targets | Where-Object { -not $_.Supported })
if ($unsupported.Count -gt 0) {
    if ($RevitVersion) {
        Write-Host "Revit $($unsupported[0].Version) reports .NET $($unsupported[0].Major), which this add-in version does not target (it supports .NET 8 and .NET 10). Nothing was built or deployed." -ForegroundColor Red
        exit 1
    }
    foreach ($t in $unsupported) {
        Write-Warning "Skipping Revit $($t.Version): it reports .NET $($t.Major), which this add-in version does not target."
    }
    $targets = @($targets | Where-Object { $_.Supported })
    if ($targets.Count -eq 0) {
        Write-Host 'No installed Revit uses a .NET version this add-in version targets (.NET 8 or .NET 10). Nothing was built or deployed.' -ForegroundColor Red
        exit 1
    }
}

# Validate every target before starting any build or deployment. Nothing in the environment is
# changed here: per framework an SDK is only looked up (build.ps1 switches for its own build).
if ($CheckOnly -or -not $SkipBuild) {
    $sdkByTfm = @{}
    foreach ($tfm in @($targets.Tfm | Sort-Object -Unique)) {
        $sdkByTfm[$tfm] = Resolve-PiRevitDotnet -RequiredMajor (Get-DotnetMajor $tfm)
    }
    $usable = @($targets | Where-Object { $sdkByTfm[$_.Tfm] })
    $unusable = @($targets | Where-Object { -not $sdkByTfm[$_.Tfm] })

    # Several auto-detected Revit versions: deploy those some SDK can build and skip the rest with
    # a warning. Only the SDK for the Revit you use is required; an older SDK must not block it.
    if ($unusable.Count -gt 0 -and $usable.Count -gt 0 -and -not $RevitVersion) {
        foreach ($t in $unusable) {
            Write-Warning "Skipping Revit $($t.Version): it needs the .NET $(Get-DotnetMajor $t.Tfm) SDK, which was not found. Install that SDK to deploy it too."
        }
        $targets = $usable
        $unusable = @()
    }
    if ($unusable.Count -gt 0) {
        $context = 'Detected Revit: ' + (($targets | ForEach-Object { Get-TargetLabel $_ }) -join ', ')
        $needed = ($unusable | ForEach-Object { Get-DotnetMajor $_.Tfm } | Measure-Object -Maximum).Maximum
        Write-PiRevitSdkHelp -RequiredMajor $needed -Context $context -OfferDownload:$OfferDownload
        exit 1
    }
    $noticed = @{}
    foreach ($t in $targets) {
        $sdk = $sdkByTfm[$t.Tfm]
        $key = "$($sdk.Source)|$($sdk.Version)"
        if ($sdk.Source -ne 'PATH' -and -not $noticed.ContainsKey($key)) {
            $noticed[$key] = $true
            Write-PiRevitDotnetNotice -Resolved $sdk
        }
    }
}
if ($CheckOnly) { exit 0 }

# A running Revit keeps RevitBridge.dll locked. Clearing the add-in folder would delete the
# Roslyn files and deps.json first and then fail on the locked dll: a half-deleted add-in.
if (Get-Process Revit -ErrorAction SilentlyContinue) {
    throw 'Revit is running. Close every Revit window, then run deploy.ps1 again.'
}

# Full path without a trailing backslash, for comparing folders; $null when it cannot be formed.
function Get-NormalPath([string]$path) {
    try { return [System.IO.Path]::GetFullPath($path).TrimEnd('\') } catch { return $null }
}

# -SkipBuild only: the output folder holds whatever was built last, for any Revit on that
# framework. Returns $null when the recorded Revit folder is this target's, else a reason.
function Get-SkipBuildProblem($t) {
    $record = Join-Path $PSScriptRoot "..\src\Revit\bin\$Configuration\$($t.Tfm).revit-api.txt"
    $recorded = $null
    try {
        if (Test-Path -LiteralPath $record -PathType Leaf) {
            $recorded = (Get-Content -LiteralPath $record -Raw -Encoding UTF8 -ErrorAction Stop).Trim()
        }
    }
    catch { $recorded = $null }
    $fix = "Run deploy.ps1 without -SkipBuild, or run scripts\build.ps1 -TargetFramework $($t.Tfm) -RevitApiPath `"$($t.Path)`" first."
    if (-not $recorded) {
        return [pscustomobject]@{
            Reason  = 'build output has no record of its Revit'
            Message = "The existing build output for $($t.Tfm) has no record of which Revit it was compiled against, so nothing was deployed for Revit $($t.Version). $fix"
        }
    }
    $a = Get-NormalPath $recorded
    $b = Get-NormalPath $t.Path
    if ($a -and $b -and ($a -ieq $b)) { return $null }
    return [pscustomobject]@{
        Reason  = 'build output is for another Revit'
        Message = "The existing build output for $($t.Tfm) was compiled against '$recorded', so nothing was deployed for Revit $($t.Version). $fix"
    }
}

# For each Revit (oldest first): build against that Revit's own RevitAPI.dll, then deploy it.
# A failed build is reported and the next Revit still gets its add-in; the exit code tells.
# (Deploying right after each build matters: two Revits on the same framework share one output folder.)
$deployed = @()
$notDeployed = @()
foreach ($t in $targets) {
    if (-not $SkipBuild) {
        $buildOk = $true
        $global:LASTEXITCODE = 0
        try {
            & (Join-Path $PSScriptRoot 'build.ps1') -Configuration $Configuration -RevitApiPath $t.Path -TargetFramework $t.Tfm -NoSdkNotice
            if ($LASTEXITCODE -ne 0) { $buildOk = $false }
        }
        catch {
            $buildOk = $false
            Write-Host $_.Exception.Message
        }
        if (-not $buildOk) {
            Write-Warning "The add-in build for Revit $($t.Version) failed; nothing was deployed for it."
            $notDeployed += [pscustomobject]@{ Version = $t.Version; Reason = 'build failed' }
            continue
        }
    }
    else {
        $problem = Get-SkipBuildProblem $t
        if ($problem) {
            Write-Warning $problem.Message
            $notDeployed += [pscustomobject]@{ Version = $t.Version; Reason = $problem.Reason }
            continue
        }
    }

    $sourceDir = Join-Path $PSScriptRoot "..\src\Revit\bin\$Configuration\$($t.Tfm)"
    $dll = Join-Path $sourceDir 'RevitBridge.dll'
    if (-not (Test-Path -LiteralPath $dll)) {
        throw "Build output not found: $dll. Run scripts\build.ps1 first (or omit -SkipBuild)."
    }

    $addinsDir = Join-Path $env:APPDATA "Autodesk\Revit\Addins\$($t.Version)"
    $targetDir = Join-Path $addinsDir 'RevitBridge'

    # Replace the add-in folder instead of copying over it. It holds nothing but our own
    # build output, and an additive copy leaves files from the previous release behind --
    # a renamed or downgraded dependency stays next to the new one for Revit to load.
    if (Test-Path -LiteralPath $targetDir) {
        try {
            Remove-Item -LiteralPath $targetDir -Recurse -Force -ErrorAction Stop
        }
        catch {
            throw "Could not clear '$targetDir': $($_.Exception.Message). Close Revit $($t.Version) and run deploy.ps1 again."
        }
    }
    New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

    # execute_csharp ships Roslyn: copy the ENTIRE build output (RevitBridge.dll, pdb, deps.json
    # and the compiler\ subfolder with the script compiler and its Microsoft.CodeAnalysis
    # dependency closure) into the add-in folder.
    Copy-Item -Path (Join-Path $sourceDir '*') -Destination $targetDir -Recurse -Force
    Copy-Item (Join-Path $PSScriptRoot '..\src\Revit\RevitBridge.addin') $addinsDir -Force

    Write-Host "Deployed Revit bridge add-in to $addinsDir (Revit $($t.Version), $($t.Tfm))" -ForegroundColor Green
    $deployed += $t.Version
}

if ($notDeployed.Count -gt 0) {
    Write-Host ''
    if ($deployed.Count -gt 0) { Write-Host ('Deployed: Revit ' + ($deployed -join ', ')) -ForegroundColor Green }
    else { Write-Host 'Deployed: none' }
    Write-Host ('Not deployed: ' + (($notDeployed | ForEach-Object { "Revit $($_.Version) ($($_.Reason))" }) -join ', ')) -ForegroundColor Red
    if ($deployed.Count -gt 0) { Write-Host 'Restart Revit to load the deployed add-in(s). Verify with: scripts\revit.ps1 ping' }
    exit 1
}

Write-Host 'Restart Revit to load it. Verify with: scripts\revit.ps1 ping'
