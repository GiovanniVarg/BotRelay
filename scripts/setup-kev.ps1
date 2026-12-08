[CmdletBinding()]
param(
    [string]$DataRoot = (Join-Path ([Environment]::GetFolderPath('UserProfile')) '.relay-data'),
    [string]$RuntimeArchive
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Release = 'b12977'
$ArchiveSize = 25598865L
$MinimumFree = 3GB
$ManifestHash = '1c2d1b97e88188761689ba34eb5f28b784e73981cebd4e1c100802baff8f755c'

if ($env:OS -cne 'Windows_NT' -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne [Runtime.InteropServices.Architecture]::X64) {
    throw 'Managed KEV supports Windows x64. Configure an existing loopback KEV service on other systems.'
}

function Resolve-LocalPath([string]$Value) {
    if ($Value -notmatch '^[A-Za-z]:[\\/]' -or $Value.Substring(2).Contains(':')) {
        throw 'KEV setup requires a fully qualified path on a local Windows drive.'
    }
    $path = [IO.Path]::GetFullPath($Value)
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
    if ($drive.DriveType -ne [IO.DriveType]::Fixed) {
        throw 'KEV setup requires a fixed local drive.'
    }
    return $path
}

function Assert-Directory([string]$Path, [switch]$Create) {
    $ancestors = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    for ($item = [IO.DirectoryInfo]::new($Path); $null -ne $item; $item = $item.Parent) {
        $ancestors.Push($item)
    }
    while ($ancestors.Count -gt 0) {
        $item = $ancestors.Pop()
        if (-not (Test-Path -LiteralPath $item.FullName)) {
            if (-not $Create) { throw 'A required KEV directory is missing.' }
            [void][IO.Directory]::CreateDirectory($item.FullName)
        }
        $actual = Get-Item -LiteralPath $item.FullName -Force
        if (-not $actual.PSIsContainer -or ($actual.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'KEV setup will not follow a linked directory.'
        }
    }
}

function Assert-File([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    $linkType = $item.PSObject.Properties['LinkType']
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($null -ne $linkType -and $linkType.Value)) {
        throw 'KEV setup requires ordinary files without links.'
    }
    return $item
}

function Assert-Headroom([long]$Remaining) {
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($DataRoot))
    if ($drive.AvailableFreeSpace -lt ($MinimumFree + $Remaining)) {
        throw 'KEV setup needs enough space for the remaining pinned files while leaving 3 GiB free.'
    }
}

function Test-PinnedFile([string]$Path, [long]$Size, [string]$Hash) {
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $file = Assert-File $Path
    return ($file.Length -eq $Size -and (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ieq $Hash)
}

function Remove-Partial([string]$Path) {
    if (Test-Path -LiteralPath $Path) {
        $null = Assert-File $Path
        [IO.File]::Delete($Path)
    }
}

function Receive-PinnedFile([uri]$Url, [string]$Target, [long]$Size, [string]$Hash, [long]$LaterBytes, [string[]]$Hosts) {
    if (Test-PinnedFile $Target $Size $Hash) { return }
    Remove-Partial $Target
    Assert-Headroom ($Size + $LaterBytes)
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseDefaultCredentials = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $deadline = [Threading.CancellationTokenSource]::new([TimeSpan]::FromMinutes(30))
    $client.Timeout = [Threading.Timeout]::InfiniteTimeSpan
    $response = $null
    try {
        for ($hop = 0; $hop -le 5; $hop++) {
            if ($Url.Scheme -cne 'https' -or $Url.Port -ne 443 -or $Url.UserInfo -or $Url.Fragment -or $Hosts -notcontains $Url.DnsSafeHost) {
                throw 'The pinned KEV download returned an unrecognized delivery address.'
            }
            $response = $client.GetAsync($Url, [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $deadline.Token).GetAwaiter().GetResult()
            $status = [int]$response.StatusCode
            if ($status -notin @(301, 302, 303, 307, 308)) { break }
            $next = $response.Headers.Location
            $response.Dispose()
            $response = $null
            if ($null -eq $next -or $hop -eq 5) { throw 'The pinned KEV download could not be resolved.' }
            $Url = [uri]::new($Url, $next)
        }
        if ($null -eq $response -or [int]$response.StatusCode -ne 200) {
            throw 'The official KEV asset could not be downloaded.'
        }
        $contentLength = $response.Content.Headers.ContentLength
        if ($null -ne $contentLength -and $contentLength -ne $Size) {
            throw 'The official KEV asset reported the wrong length.'
        }
        $source = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
        try {
            $dest = [IO.File]::Open($Target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
            try {
                $buffer = [byte[]]::new(1048576)
                $written = 0L
                $checkAt = 0L
                while (($count = $source.ReadAsync($buffer, 0, $buffer.Length, $deadline.Token).GetAwaiter().GetResult()) -ne 0) {
                    if ($written + $count -gt $Size) { throw 'The KEV download exceeded its pinned length.' }
                    if ($written -ge $checkAt) {
                        Assert-Headroom ($Size - $written + $LaterBytes)
                        $checkAt = $written + 16MB
                    }
                    $dest.Write($buffer, 0, $count)
                    $written += $count
                }
                if ($written -ne $Size) { throw 'The KEV download ended before its pinned length.' }
                $dest.Flush($true)
            } finally {
                $dest.Dispose()
            }
        } finally {
            $source.Dispose()
        }
        if (-not (Test-PinnedFile $Target $Size $Hash)) { throw 'The KEV download failed release integrity verification.' }
    } catch {
        Remove-Partial $Target
        throw
    } finally {
        if ($null -ne $response) { $response.Dispose() }
        $deadline.Dispose()
        $client.Dispose()
    }
}

function Assert-RuntimeFiles([string]$Directory) {
    Assert-Directory $Directory
    $children = @(Get-ChildItem -LiteralPath $Directory -Force)
    if ($children.Count -ne $Pins.files.Count) { throw 'The installed KEV runtime directory contains unexpected files.' }
    foreach ($entry in $Pins.files) {
        if (-not (Test-PinnedFile (Join-Path $Directory $entry.name) $entry.size $entry.sha256)) {
            throw 'An installed KEV runtime file does not match the release pin.'
        }
    }
}

function Expand-PinnedRuntime([string]$Archive, [string]$Stage) {
    $file = Assert-File $Archive
    if ($file.Length -ne $ArchiveSize) { throw 'The KEV runtime archive has the wrong length.' }
    $archiveStream = [IO.File]::Open($Archive, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try {
            $hash = [BitConverter]::ToString($sha256.ComputeHash($archiveStream)).Replace('-', '')
        } finally {
            $sha256.Dispose()
        }
        if ($hash -ine $Pins.archiveSha256) { throw 'The KEV runtime archive failed release integrity verification.' }
        $archiveStream.Position = 0
        $zip = [IO.Compression.ZipArchive]::new($archiveStream, [IO.Compression.ZipArchiveMode]::Read, $true)
        try {
            if ($zip.Entries.Count -eq 0 -or $zip.Entries.Count -gt 64) { throw 'The pinned KEV archive has an unexpected entry count.' }
            $entries = [Collections.Generic.Dictionary[string,IO.Compression.ZipArchiveEntry]]::new([StringComparer]::OrdinalIgnoreCase)
            foreach ($entry in $zip.Entries) {
                if ($entry.FullName -notmatch '^[A-Za-z0-9][A-Za-z0-9.-]{0,95}$' -or $entry.Name -cne $entry.FullName -or
                    ((($entry.ExternalAttributes -shr 16) -band 0xf000) -eq 0xa000) -or $entries.ContainsKey($entry.FullName)) {
                    throw 'The pinned KEV archive contains a linked, duplicate or non-flat entry.'
                }
                $entries.Add($entry.FullName, $entry)
            }
            Assert-Directory $Stage -Create
            $allowedNames = @($Pins.files | ForEach-Object { $_.name })
            foreach ($child in @(Get-ChildItem -LiteralPath $Stage -Force)) {
                if ($child.Name -cnotin $allowedNames) { throw 'The KEV runtime staging directory contains an unexpected file.' }
                $null = Assert-File $child.FullName
            }
            foreach ($pinned in $Pins.files) {
                $entry = $null
                if (-not $entries.TryGetValue([string]$pinned.name, [ref]$entry) -or
                    $entry.FullName -cne $pinned.name -or $entry.Length -ne $pinned.size) {
                    throw 'A required KEV runtime archive entry does not match its pin.'
                }
                $target = Join-Path $Stage $pinned.name
                if (Test-PinnedFile $target $pinned.size $pinned.sha256) { continue }
                Remove-Partial $target
                $source = $entry.Open()
                try {
                    $dest = [IO.File]::Open($target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
                    try {
                        $buffer = [byte[]]::new(65536)
                        $written = 0L
                        while (($count = $source.Read($buffer, 0, $buffer.Length)) -ne 0) {
                            if ($written + $count -gt $pinned.size) { throw 'A KEV runtime file exceeded its pinned length.' }
                            $dest.Write($buffer, 0, $count)
                            $written += $count
                        }
                        $dest.Flush($true)
                    } finally {
                        $dest.Dispose()
                    }
                } finally {
                    $source.Dispose()
                }
                if (-not (Test-PinnedFile $target $pinned.size $pinned.sha256)) { throw 'A KEV runtime file failed verification.' }
            }
            Assert-RuntimeFiles $Stage
        } finally {
            $zip.Dispose()
        }
    } finally {
        $archiveStream.Dispose()
    }
}

$DataRoot = Resolve-LocalPath $DataRoot
$ManifestPath = Join-Path $PSScriptRoot 'kev-runtime-release.json'
Assert-Directory $PSScriptRoot
$manifestFile = Assert-File $ManifestPath
if ($manifestFile.Length -gt 16384) {
    throw 'The KEV release manifest does not match its pin.'
}
$manifestBytes = [IO.File]::ReadAllBytes($ManifestPath)
$manifestDigest = [Security.Cryptography.SHA256]::Create()
try {
    $manifestHashActual = [BitConverter]::ToString($manifestDigest.ComputeHash($manifestBytes)).Replace('-', '')
} finally {
    $manifestDigest.Dispose()
}
if ($manifestBytes.Length -gt 16384 -or $manifestHashActual -ine $ManifestHash) {
    throw 'The KEV release manifest does not match its pin.'
}
$Pins = [Text.Encoding]::UTF8.GetString($manifestBytes) | ConvertFrom-Json
if ($Pins.version -ne 1 -or $Pins.runtimeRelease -cne $Release -or $Pins.modelFile -cne 'Kev-0.8B-Q8_0.gguf' -or $Pins.files.Count -ne 23) {
    throw 'The KEV release manifest is invalid.'
}

Add-Type -AssemblyName System.Net.Http
Add-Type -AssemblyName System.IO.Compression

$KevRoot = Join-Path $DataRoot 'kev'
$RuntimeRoot = Join-Path $KevRoot 'runtime'
$ModelsRoot = Join-Path $KevRoot 'models'
Assert-Directory $RuntimeRoot -Create
Assert-Directory $ModelsRoot -Create
$lockPath = Join-Path $KevRoot 'setup.lock'
if (Test-Path -LiteralPath $lockPath) { $null = Assert-File $lockPath }
$lock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
try {
    $runtime = Join-Path $RuntimeRoot $Release
    $model = Join-Path $ModelsRoot $Pins.modelFile
    $modelReady = Test-PinnedFile $model $Pins.modelSize $Pins.modelSha256
    if ((Test-Path -LiteralPath $model) -and -not $modelReady) {
        throw 'The existing KEV model does not match its pin. Inspect the configured KEV data directory.'
    }
    if (Test-Path -LiteralPath $runtime) {
        Assert-RuntimeFiles $runtime
    } else {
        $stage = Join-Path $RuntimeRoot ($Release + '.partial')
        $scratch = Join-Path $KevRoot ($Release + '.zip.partial')
        $runtimeBytes = [long](($Pins.files | Measure-Object -Property size -Sum).Sum)
        $modelBytes = if ($modelReady) { 0L } else { [long]$Pins.modelSize }
        if ($RuntimeArchive) {
            $archive = Resolve-LocalPath $RuntimeArchive
            Assert-Directory ([IO.Path]::GetDirectoryName($archive))
            Assert-Headroom ($runtimeBytes + $modelBytes)
        } else {
            $archive = $scratch
            Receive-PinnedFile ([uri]$Pins.runtimeUrl) $archive $ArchiveSize $Pins.archiveSha256 ($runtimeBytes + $modelBytes) @('github.com', 'release-assets.githubusercontent.com')
            Assert-Headroom ($runtimeBytes + $modelBytes)
        }
        try {
            Expand-PinnedRuntime $archive $stage
            [IO.Directory]::Move($stage, $runtime)
        } finally {
            if (-not $RuntimeArchive) { Remove-Partial $scratch }
        }
    }
    if (-not $modelReady) {
        $partial = $model + '.partial'
        Receive-PinnedFile ([uri]$Pins.modelUrl) $partial $Pins.modelSize $Pins.modelSha256 0 @(
            'huggingface.co', 'cas-bridge.xethub.hf.co', 'cdn-lfs.huggingface.co',
            'cdn-lfs-us-1.huggingface.co', 'cdn-lfs.hf.co', 'cdn-lfs-us-1.hf.co', 'us.aws.cdn.hf.co'
        )
        Assert-Headroom 0
        [IO.File]::Move($partial, $model)
    }
    [pscustomobject]@{
        status = 'ready'
        runtime = $runtime
        model = $model
        endpoint = 'http://127.0.0.1:8009'
        modelAlias = 'kev-latest'
    } | ConvertTo-Json -Compress
} finally {
    $lock.Dispose()
}
