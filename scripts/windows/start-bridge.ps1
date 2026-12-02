$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent (Split-Path -Parent $dir)
$bridge = Join-Path $root 'bridge'
Set-Location $bridge

$pidFile = Join-Path $bridge 'bridge.pid'
if (Test-Path $pidFile) {
    $old = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($old -and (Get-Process -Id $old -ErrorAction SilentlyContinue)) { exit 0 }
}

if (-not (Test-Path (Join-Path $bridge 'config.json'))) {
    Write-Error "缺少 bridge/config.json,请先复制 config.example.json 并填写。"
}

$stdout = Join-Path $bridge 'stdout.log'
$stderr = Join-Path $bridge 'stderr.log'
$p = Start-Process -FilePath 'node' -ArgumentList 'bridge.mjs' -WorkingDirectory $bridge -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
Set-Content -Path $pidFile -Value $p.Id
Write-Output "Started bridge, PID $($p.Id)"
