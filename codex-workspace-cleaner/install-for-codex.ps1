$ErrorActionPreference = 'Stop'
function Get-CleanerDigest([string]$FilePath) {
    $stream = [IO.File]::OpenRead($FilePath)
    $hash = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '') }
    finally { $hash.Dispose(); $stream.Dispose() }
}
$python = Get-Command python.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
& $python.Source -I -c "import sys; sys.exit(0 if (3,12)<=sys.version_info[:2]<(3,15) else 1)"
if ($LASTEXITCODE -ne 0) { throw 'Python 3.12 to 3.14 is required on PATH.' }
$homePath = Join-Path $env:USERPROFILE '.codex'
if ($env:CODEX_HOME -and [IO.Path]::GetFullPath($env:CODEX_HOME) -ne $homePath) {throw 'Only default Codex home is supported.'}
$dest = Join-Path $homePath 'skills\codex-workspace-cleaner'
$items = @('agents\openai.yaml','scripts\chat.py','scripts\folder.py','scripts\live.py','references\operations.zh-CN.md','SKILL.md')
$known = @{
    'SKILL.md' = @('6273879CD28693FEC964EFD21CE8E6C5554DB75FB2E21EAAEE854C9C2CBC25C1','F653AF5B8B0BB0408C56155CB797AA8604594B79F4F1A4D79FFD63001946D82E')
    'scripts\chat.py' = @('07DED3337928B46CE52687A26914B86550A0713B3AE57C8ED7B22962BFE2A907','6AC0E3EEBAA5892620A0E82C6BACEF6F9A0E9BB2626DB9C1787BCBCCFD862239')
    'scripts\live.py' = @('659E951FD4C3EC58EAF8A5A825984AE4F022A52994EF1AB1039165CAB1A3463A')
    'references\operations.zh-CN.md' = @('6DE8A9BBD391F80DCD1B688433C0DBB8DB8AE26D656ABD90677C47027AAE3959')
}
$upgrade = @{}
foreach ($dir in @($homePath, (Join-Path $homePath 'skills'), $dest, "$dest\agents", "$dest\scripts", "$dest\references")) {
    if (Test-Path -LiteralPath $dir) {
        $item = Get-Item -LiteralPath $dir -Force
        if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {throw "Unsafe target $dir"}
    }
}
foreach ($rel in $items) {
    $src = Join-Path $PSScriptRoot $rel
    $to = Join-Path $dest $rel
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {throw "Missing $src"}
    if (Test-Path -LiteralPath $to) {
        if ((Get-Item -LiteralPath $to -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {throw "Unsafe target $to"}
        $current = Get-CleanerDigest $to
        if ($current -ne (Get-CleanerDigest $src)) {
            if ($known[$rel] -notcontains $current) {throw "Custom file preserved. Stop: $to"}
            $upgrade[$rel] = $current
        }
    }
}
foreach ($rel in $items) {
    $src = Join-Path $PSScriptRoot $rel
    $to = Join-Path $dest $rel
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($to)) | Out-Null
    if ($upgrade.ContainsKey($rel)) {
        $staged = $to + '.new-' + [guid]::NewGuid().ToString('N')
        [IO.File]::Copy($src,$staged,$false)
        if ((Get-CleanerDigest $to) -ne $upgrade[$rel]) {throw "File changed: $to"}
        [IO.File]::Replace($staged,$to,($to + '.bak-' + [guid]::NewGuid().ToString('N')))
    } elseif (-not (Test-Path -LiteralPath $to)) {[IO.File]::Copy($src,$to,$false)}
    if ((Get-CleanerDigest $to) -ne (Get-CleanerDigest $src)) {throw "Verification failed: $to"}
}
Write-Output "Verified: $dest"
