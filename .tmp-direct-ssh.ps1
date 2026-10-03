$remote = Get-Content -Raw 'C:\Users\lnxzf\Desktop\projects\ocrdocs\.tmp-gx10-netprobe.sh'
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remote))
$cmd = "echo $b64 | base64 -d | bash"
Write-Output "b64 length: $($b64.Length)"
& 'C:\Windows\System32\OpenSSH\ssh.exe' -o BatchMode=yes -o ConnectTimeout=6 -o StrictHostKeyChecking=yes -o HostName=gx10.local nickgx10 $cmd
Write-Output "ssh exit: $LASTEXITCODE"
