$ErrorActionPreference = 'Continue'
$conv = Get-NetTCPConnection -LocalPort 3210 -State Listen -ErrorAction SilentlyContinue
if ($conv) { $conv | ForEach-Object { Write-Output "stopping pid $($_.OwningProcess)"; Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue } }
Start-Sleep -Seconds 2
$log = 'C:\Users\lnxzf\Desktop\projects\ocrdocs\.tmp-bulktest\server.log'
$p = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','C:\Users\lnxzf\Desktop\projects\ocrdocs\.tmp-run-local.ps1' -WindowStyle Hidden -PassThru
Write-Output "LAUNCHED wrapper pid=$($p.Id)"
Start-Sleep -Seconds 30
Get-Content $log -ErrorAction SilentlyContinue | Select-Object -Last 12
