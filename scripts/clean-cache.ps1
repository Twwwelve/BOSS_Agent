# Remove only regenerable project caches. Business data and dependencies are excluded.
[CmdletBinding(SupportsShouldProcess = $true)]
param()

$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..')).TrimEnd('\', '/')
$projectPrefix = $projectRoot + [IO.Path]::DirectorySeparatorChar

function Assert-ProjectPath([string]$Path) {
    $resolved = [IO.Path]::GetFullPath($Path)
    if (-not $resolved.StartsWith($projectPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing path outside project: $resolved"
    }
    # Do not traverse junctions or symbolic links, including parent directories.
    $cursor = $resolved
    while ($cursor -ne $projectRoot) {
        if (Test-Path -LiteralPath $cursor) {
            $item = Get-Item -LiteralPath $cursor -Force
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Refusing linked path: $cursor"
            }
        }
        $cursor = Split-Path -Parent $cursor
    }
    return $resolved
}

function Get-CacheDirectories([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return }
    $safe = Assert-ProjectPath $Path
    foreach ($child in Get-ChildItem -LiteralPath $safe -Directory -Force) {
        if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        if ($child.Name -in @('__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache')) {
            $child.FullName
        } else {
            Get-CacheDirectories $child.FullName
        }
    }
}

$targets = @(
    '.pytest_cache', '.mypy_cache', '.ruff_cache', '__pycache__',
    'work/__pycache__', 'work/npm-cache', 'frontend/node_modules/.vite',
    'frontend/node_modules/.vite-temp', 'frontend/tsconfig.tsbuildinfo'
) | ForEach-Object { Join-Path $projectRoot $_ }
foreach ($source in @('backend', 'tests', 'scripts', 'frontend/src', 'frontend/tests', 'extension')) {
    $targets += @(Get-CacheDirectories (Join-Path $projectRoot $source))
}

[long]$removedBytes = 0
[int]$removedCount = 0
foreach ($target in ($targets | Sort-Object -Unique)) {
    if (-not (Test-Path -LiteralPath $target)) { continue }
    $safe = Assert-ProjectPath $target
    $item = Get-Item -LiteralPath $safe -Force
    if ($item.PSIsContainer) {
        $entries = @(Get-ChildItem -LiteralPath $safe -Recurse -Force)
        if ($entries | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }) {
            throw "Refusing cache containing linked entries: $safe"
        }
        $bytes = ($entries | Where-Object { -not $_.PSIsContainer } | Measure-Object Length -Sum).Sum
    } else {
        $bytes = $item.Length
    }
    if ($PSCmdlet.ShouldProcess($safe, 'Remove regenerable cache')) {
        Remove-Item -LiteralPath $safe -Recurse -Force
        $removedBytes += [long]$bytes
        $removedCount++
    }
}
Write-Output ('Removed {0} cache entries, {1:N2} MiB. Kept data, work history, .venv, node_modules and frontend/dist.' -f $removedCount, ($removedBytes / 1MB))
