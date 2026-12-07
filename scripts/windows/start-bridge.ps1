$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent (Split-Path -Parent $dir)
$bridge = Join-Path $root 'bridge'
Set-Location $bridge

if (-not (Test-Path (Join-Path $bridge 'config.json'))) {
    Write-Error "缺少 bridge/config.json,请先复制 config.example.json 并填写。"
}

$sha256 = [System.Security.Cryptography.SHA256]::Create()
$hash = -join ($sha256.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($bridge.ToLowerInvariant())) | ForEach-Object { $_.ToString('x2') })
$tag = '--tag=' + $hash.Substring(0, 8)
$existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match [regex]::Escape($tag) }
if ($existing) {
    Write-Output "Bridge already running, PID $($existing.ProcessId)"
    exit 0
}

$stdout = Join-Path $bridge 'stdout.log'
$stderr = Join-Path $bridge 'stderr.log'
$p = Start-Process -FilePath 'node' -ArgumentList @('bridge.mjs', $tag) -WorkingDirectory $bridge -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
Set-Content -Path (Join-Path $bridge 'bridge.pid') -Value $p.Id
Write-Output "Started bridge, PID $($p.Id)"
