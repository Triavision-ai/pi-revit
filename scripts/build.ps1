#Requires -Version 5.1
<#
Builds the Revit bridge add-in.

The project multi-targets net8.0-windows and net10.0-windows. The framework follows the .NET version the
installed Revit reports (.NET 8 for Revit 2025/2026 as released, .NET 10 for Revit 2027; an update can move
a Revit to .NET 10, seen with Revit 2025 update 25.5).
Omit -TargetFramework to build both; pass one to build only it (e.g. when only one Revit is installed).
When the .NET SDK on PATH is too old, an SDK unpacked in a per-user folder is used for this build only;
the caller's environment variables are restored afterwards.

Usage:
  scripts\build.ps1
  scripts\build.ps1 -Configuration Debug
  scripts\build.ps1 -TargetFramework net10.0-windows -RevitApiPath "C:\Program Files\Autodesk\Revit 2027"
#>
param(
    [string]$Configuration = 'Release',
    [string]$RevitApiPath = '',
    [string]$TargetFramework = '',
    # deploy.ps1 passes this: it has already printed which SDK is used.
    [switch]$NoSdkNotice
)

$ErrorActionPreference = 'Stop'
$project = Join-Path $PSScriptRoot '..\src\Revit\RevitBridge.csproj'

. (Join-Path $PSScriptRoot 'check-sdk.ps1')

# This script is the only place that switches to a per-user SDK. It changes PATH, DOTNET_ROOT
# and the first-run defaults for its own build and puts every one of them back afterwards, so a
# PowerShell session that runs it is left as it was found (also on exit 1 and on a failed build).
$environmentBefore = Save-PiRevitDotnetEnvironment
try {
    $frameworks = if ($TargetFramework) { $TargetFramework -split ';' } else {
        ([xml](Get-Content $project -Raw)).Project.PropertyGroup.TargetFrameworks | Where-Object { $_ } | ForEach-Object { $_ -split ';' }
    }
    if (-not (Test-PiRevitSdk -TargetFrameworks $frameworks -Quiet:$NoSdkNotice)) { exit 1 }

    $buildArgs = @('build', $project, '-c', $Configuration)

    # Stamp the package version into the assembly so the bridge can report which release
    # the deployed add-in came from; the pi extension compares it against its own package
    # version at session start to detect partial updates.
    $packageJson = Join-Path $PSScriptRoot '..\package.json'
    if (Test-Path $packageJson) {
        $packageVersion = (Get-Content $packageJson -Raw | ConvertFrom-Json).version
        if ($packageVersion) {
            $buildArgs += "-p:Version=$packageVersion"
        }
    }
    if ($TargetFramework) {
        # Override TargetFrameworks (plural) rather than TargetFramework: NuGet restore ignores a
        # single -p:TargetFramework and still restores every framework the project declares, so a
        # machine without the .NET 10 SDK fails the whole build with NETSDK1045 even when only
        # net8.0 was asked for. Overriding the list restricts restore + build to this one framework.
        $buildArgs += "-p:TargetFrameworks=$TargetFramework"
    }
    if ($RevitApiPath) {
        $buildArgs += "-p:RevitApiPath=$RevitApiPath"
    }

    # No welcome banner, HTTPS development certificate or PATH change on a first SDK run (see check-sdk.ps1).
    Set-PiRevitDotnetDefaults

    & dotnet @buildArgs
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet build failed with exit code $LASTEXITCODE."
    }
}
finally {
    Restore-PiRevitDotnetEnvironment -Snapshot $environmentBefore
}
