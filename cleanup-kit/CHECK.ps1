# Read-only integrity and runtime check. No installation, cleanup or network.
$ErrorActionPreference = 'Stop'
function Get-PackageDigest([string]$Path) {
    $f = [IO.File]::OpenRead($Path)
    $h = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($h.ComputeHash($f)).Replace('-', '').ToLowerInvariant() }
    finally { $h.Dispose(); $f.Dispose() }
}
$root = [IO.Path]::GetFullPath($PSScriptRoot)
$manifest = Join-Path $root 'SHA256SUMS'
$seen = @{}
foreach ($line in [IO.File]::ReadAllLines($manifest)) {
    if ($line -notmatch '^([0-9a-f]{64})  ([a-zA-Z0-9_./-]+)$') { throw 'Invalid checksum entry' }
    $expected = $Matches[1]
    $name = $Matches[2]
    if ($seen.ContainsKey($name) -or $name.StartsWith('/') -or $name.Contains('..')) {throw 'Invalid filename'}
    $seen[$name] = $true
    $file = $root
    foreach ($part in $name.Split('/')) {
        $file = Join-Path $file $part
        if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw "Link found: $name" }
    }
    if ((Get-PackageDigest $file) -ne $expected) { throw "Checksum mismatch: $name" }
}
foreach ($key in @('START-HERE.md','CHECK.ps1','README.md','LICENSE','RELEASE.json',
        'codex-workspace-cleaner/SKILL.md','codex-workspace-cleaner/references/operations.zh-CN.md',
        'codex-workspace-cleaner/scripts/live.py','codex-workspace-cleaner/scripts/chat.py',
        'codex-workspace-cleaner/scripts/folder.py','dsh-workspace-chat-cleaner/SKILL.md',
        'dsh-workspace-chat-cleaner/bin/run.ps1','dsh-workspace-chat-cleaner/bin/run-folder.ps1',
        'dsh-workspace-chat-cleaner/bin/dsh-chat-cleaner.cjs','dsh-workspace-chat-cleaner/bin/dsh-folder-cleaner.cjs')) {
    if (!$seen.ContainsKey($key)) {throw "Manifest entry missing: $key"}
}
$pending = New-Object 'Collections.Generic.Stack[string]'
$pending.Push($root)
while ($pending.Count -gt 0) {
    foreach ($f in [IO.Directory]::EnumerateFileSystemEntries($pending.Pop())) {
        $attr = [IO.File]::GetAttributes($f)
        if ($attr -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link' }
        if ($attr -band [IO.FileAttributes]::Directory) { $pending.Push($f); continue }
        $rel = $f.Substring($root.Length+1).Replace('\','/')
        if ($rel -ne 'SHA256SUMS' -and !$seen.ContainsKey($rel)) {throw "Unlisted file: $rel"}
    }
}
Write-Output "Integrity OK: $($seen.Count) files. No data changed."
$ok = $false
foreach ($py in @(Get-Command python.exe -All -CommandType Application -ErrorAction SilentlyContinue)) {
    if ($py.Source -match '\\WindowsApps\\' -or $py.Source.StartsWith($root+'\')) {continue}
    $v = & $py.Source -I -B -c "import sys,sqlite3,msvcrt; print(sys.version.split()[0]);sys.exit(0 if (3,12)<=sys.version_info[:2]<(3,15) else 1)"
    if ($LASTEXITCODE -eq 0) { Write-Output "Compatible Python $v $($py.Source)"; $ok=$true; break }
}
if (!$ok) { Write-Output 'Python 3.12-3.14 not detected on PATH. Locate an existing interpreter before using Codex mode.' }
Write-Output ('DSH profile directory found: ' + [IO.Directory]::Exists((Join-Path $env:USERPROFILE '.dsh')))
Write-Output ('Codex profile directory found: ' + [IO.Directory]::Exists((Join-Path $env:USERPROFILE '.codex')))
Write-Output 'Layout compatibility is checked by the selected tool. Read START-HERE.md.'
exit 0
