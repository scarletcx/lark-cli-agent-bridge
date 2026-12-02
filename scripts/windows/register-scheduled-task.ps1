$ErrorActionPreference = 'Stop'

$taskName = 'LarkAgentBridge'
$startScript = Join-Path $PSScriptRoot 'start-bridge.ps1'

if (-not (Test-Path $startScript)) { throw "找不到 $startScript" }

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$startScript`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$trigger.Delay = 'PT30S'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
  -Description '飞书私聊 -> 本地 AI Agent 桥接' -Force | Out-Null

Write-Output "已注册计划任务: $taskName(登录后延迟 30 秒启动)"
Write-Output "手动启动: Start-ScheduledTask -TaskName $taskName"
Write-Output "删除自启: Unregister-ScheduledTask -TaskName $taskName -Confirm:`$false"
