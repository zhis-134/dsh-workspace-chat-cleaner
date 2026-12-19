# ASCII-only Windows PowerShell 5.1 launcher for dsh-folder-cleaner.cjs.
# It locates the DSH/Electron executable and runs it as Node with the
# packaged core script. Arguments are passed as base64 UTF-8 JSON so
# Chinese titles and spaces survive without fragile command-line quoting.

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$core = Join-Path $here 'dsh-folder-cleaner.cjs'

function Find-DshRuntime {
    $explicit = $env:DSH_CHAT_CLEANER_EXE
    if ($explicit -and (Test-Path -LiteralPath $explicit -PathType Leaf)) { return $explicit }
    if ($env:DSH_NODE_EXECUTABLE -and (Test-Path -LiteralPath $env:DSH_NODE_EXECUTABLE -PathType Leaf)) { return $env:DSH_NODE_EXECUTABLE }

    # If DSH is running, its executable path is exposed by the process list.
    try {
        $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'DeepSeek Harness.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath })
        if ($procs.Count -gt 0) { return $procs[0].ExecutablePath }
    } catch { }

    # Installed application registration (InstallLocation or DisplayIcon).
    $uninstallRoots = @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($root in $uninstallRoots) {
        try {
            $entries = @(Get-ItemProperty -Path $root -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'DeepSeek.*Harness|DSH' })
            foreach ($entry in $entries) {
                $candidates = @()
                if ($entry.DisplayIcon) {
                    $icon = [string]$entry.DisplayIcon
                    $candidates += ($icon -replace ',\d+$', '').Trim('"')
                }
                if ($entry.InstallLocation) {
                    $candidates += (Join-Path ([string]$entry.InstallLocation) 'DeepSeek Harness.exe')
                }
                foreach ($candidate in $candidates) {
                    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf) -and ((Split-Path -Leaf $candidate) -match 'DeepSeek|Harness')) { return $candidate }
                }
            }
        } catch { }
    }

    # Start Menu / Desktop shortcuts.
    $shortcutRoots = @(
        (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
        (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
        (Join-Path $env:USERPROFILE 'Desktop'),
        (Join-Path $env:PUBLIC 'Desktop')
    )
    try {
        $shell = New-Object -ComObject WScript.Shell
        foreach ($dir in $shortcutRoots) {
            if (-not (Test-Path -LiteralPath $dir)) { continue }
            $links = @(Get-ChildItem -LiteralPath $dir -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'DeepSeek|Harness|DSH' })
            foreach ($link in $links) {
                try {
                    $sc = $shell.CreateShortcut($link.FullName)
                    if ($sc.TargetPath -and (Test-Path -LiteralPath $sc.TargetPath -PathType Leaf) -and ((Split-Path -Leaf $sc.TargetPath) -match 'DeepSeek.*Harness.*\.exe$')) { return $sc.TargetPath }
                } catch { }
            }
        }
    } catch { }

    # Last resort: a Node.js already on PATH. It must be recent enough to
    # provide zstdDecompressSync; the core script reports clearly if it is not.
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($nodeCmd -and (Test-Path -LiteralPath $nodeCmd.Source -PathType Leaf)) { return $nodeCmd.Source }
    return $null
}

$exe = Find-DshRuntime
if (-not $exe) {
    [Console]::Error.WriteLine('Cannot find DeepSeek Harness runtime or Node.js. Set DSH_CHAT_CLEANER_EXE to the full path of "DeepSeek Harness.exe" or node.exe and retry.')
    exit 3
}
if (-not (Test-Path -LiteralPath $core -PathType Leaf)) {
    [Console]::Error.WriteLine("Core script missing: $core")
    exit 3
}

try {
    $json = ConvertTo-Json -InputObject @($args) -Compress -Depth 4
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.Arguments = '"' + $core + '"'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $psi.StandardErrorEncoding = New-Object System.Text.UTF8Encoding($false)
    $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    $psi.EnvironmentVariables['DSH_CHAT_CLEANER_ARGS_B64'] = $b64
    $p = [System.Diagnostics.Process]::Start($psi)
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    $p.WaitForExit()
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::Out.Write($outTask.Result)
    [Console]::Error.Write($errTask.Result)
    exit $p.ExitCode
} catch {
    [Console]::Error.WriteLine("Failed to run AI folder cleaner: " + $_.Exception.Message)
    exit 4
}
