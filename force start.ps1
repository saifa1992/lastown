$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument '/c "C:\Users\USER\Desktop\lastown-unified-ecosystem\start-pos.cmd"' -WorkingDirectory "C:\Users\USER\Desktop\lastown-unified-ecosystem"
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName "LastownUnifiedPOS" -Action $action -Trigger $trigger -Description "Start Lastown Unified POS on login" -Force