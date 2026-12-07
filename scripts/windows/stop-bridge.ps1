$ErrorActionPreference = 'Continue'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent (Split-Path -Parent $dir)
$bridge = Join-Path $root 'bridge'
$sha256 = [System.Security.Cryptography.SHA256]::Create()
$hash = -join ($sha256.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($bridge.ToLowerInvariant())) | ForEach-Object { $_.ToString('x2') })
$tag = '--tag=' + $hash.Substring(0, 8)

$killed = 0
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match [regex]::Escape($tag) } |
    ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        $killed++
    }

if ($killed -eq 0) { Write-Output 'No bridge process found' } else { Write-Output "Stopped $killed bridge process(es)" }

$pidFile = Join-Path $bridge 'bridge.pid'
if (Test-Path $pidFile) { Remove-Item $pidFile -Force -ErrorAction SilentlyContinue }

& lark-cli.cmd event stop --force 2>$null | Out-Null
Write-Output 'Event bus stopped'
