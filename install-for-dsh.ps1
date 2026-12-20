# Optional installer: copy this skill folder into the current user's DSH skill library.
# ASCII-only text keeps Windows PowerShell 5.1 parsing safe without a BOM.

$ErrorActionPreference = 'Stop'
$src = (Resolve-Path -LiteralPath (Split-Path -Parent $MyInvocation.MyCommand.Path)).Path
$skillsRoot = Join-Path $env:USERPROFILE '.agents\skills'
$dest = Join-Path $skillsRoot 'dsh-workspace-chat-cleaner'
New-Item -ItemType Directory -Force -Path $skillsRoot | Out-Null
if ($src.TrimEnd('\').ToLowerInvariant() -eq $dest.TrimEnd('\').ToLowerInvariant()) {
    Write-Output "Already installed at: $dest"
    exit 0
}
$files = @(
    'SKILL.md', 'README.md', 'LICENSE', 'SECURITY.md', 'CONTRIBUTING.md', 'CHANGELOG.md',
    'install-for-dsh.ps1', 'install-for-dsh.cmd',
    'bin/run.ps1', 'bin/run-folder.ps1', 'bin/dsh-chat-cleaner.cmd', 'bin/ai-folder-cleaner.cmd',
    'bin/dsh-chat-cleaner.cjs', 'bin/dsh-folder-cleaner.cjs',
    'docs/DSH.zh-CN.md', 'docs/DATA-MAP.zh-CN.md', 'docs/FOLDER-CLEANUP.zh-CN.md', 'docs/OTHER-MODELS-PROMPT.zh-CN.md'
)
if ($src.StartsWith($dest + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Extract the package outside the current installation before upgrading.'
}
$backupDir = Join-Path $env:USERPROFILE '.agents\dsh-cleaner-backups'
$id = [guid]::NewGuid().ToString('N')
$stage = Join-Path $backupDir ('staging-' + $id)
$previous = Join-Path $backupDir ('previous-' + $id)
foreach ($file in $files) {
    $from = Join-Path $src $file
    $to = Join-Path $stage $file
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $to) | Out-Null
    Copy-Item -LiteralPath $from -Destination $to
    if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($from)) -cne [Convert]::ToBase64String([IO.File]::ReadAllBytes($to))) {
        throw "Installation copy failed verification: $file"
    }
}
if (Test-Path -LiteralPath $dest) {
    $old = Get-Item -LiteralPath $dest -Force
    if (-not $old.PSIsContainer -or ($old.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Refusing to replace a link or non-directory: $dest"
    }
    [IO.Directory]::Move($dest, $previous)
    Write-Output "Previous installation saved at: $previous"
}
try {
    [IO.Directory]::Move($stage, $dest)
} catch {
    if ((Test-Path -LiteralPath $previous) -and -not (Test-Path -LiteralPath $dest)) {
        [IO.Directory]::Move($previous, $dest)
    }
    throw
}
Write-Output "Installed DSH skill to: $dest"
Write-Output "Restart DSH to load the skill."
