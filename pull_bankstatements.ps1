<#
  pull_bankstatements.ps1
  -----------------------
  Run this ON THE LENOVO (Windows). It pulls the BankStatements folder
  from the gx10 over Tailscale onto the Lenovo's Desktop.

  Usage (from the folder you saved this script in):
      powershell -ExecutionPolicy Bypass -File .\pull_bankstatements.ps1

  Optional overrides:
      -User     nick                        # remote user on gx10
      -Host     gx10                        # Tailscale MagicDNS name (or 100.67.13.78)
      -Remote   /home/nick/Desktop/BankStatements
      -Dest     "$env:USERPROFILE\Desktop\BankStatements"
      -Expect   1901                        # expected PDF count (verification)
#>

[CmdletBinding()]
param(
    [string]$User   = "nick",
    [string]$RemoteHost = "gx10",
    [string]$Remote = "/home/nick/Desktop/BankStatements",
    [string]$Dest   = (Join-Path $env:USERPROFILE "Desktop\BankStatements"),
    [int]$Expect    = 1901
)

$ErrorActionPreference = "Stop"
$src = "$User@$RemoteHost`:$Remote"

Write-Host "=== BankStatements pull: gx10 -> Lenovo ===" -ForegroundColor Cyan
Write-Host "Source : $src"
Write-Host "Dest   : $Dest"
Write-Host ""

# --- Preflight: is OpenSSH scp available? ---
$scp = Get-Command scp -ErrorAction SilentlyContinue
$rsync = Get-Command rsync -ErrorAction SilentlyContinue
if (-not $scp -and -not $rsync) {
    Write-Error "Neither 'scp' nor 'rsync' found. Install OpenSSH Client (Settings > Apps > Optional features) or run this inside WSL/Git-Bash."
    exit 1
}

# --- Preflight: can we reach the gx10? ---
Write-Host "[*] Testing SSH reachability to $RemoteHost ..." -ForegroundColor Yellow
& ssh -o BatchMode=yes -o ConnectTimeout=10 "$User@$RemoteHost" "echo OK" 2>$null
if ($LASTEXITCODE -ne 0) {
    Write-Host "[!] SSH test failed. Common causes:" -ForegroundColor Red
    Write-Host "    - Tailscale not running on the Lenovo, or gx10 offline"
    Write-Host "    - Host key not accepted yet (run: ssh $User@$RemoteHost)"
    Write-Host "    - Wrong -Host/-User"
    Write-Host "  Retrying interactively once so you can accept the host key / enter a password..."
    & ssh "$User@$RemoteHost" "echo OK"
    if ($LASTEXITCODE -ne 0) { Write-Error "Still cannot reach $RemoteHost. Aborting."; exit 1 }
}

# --- Ensure destination exists ---
if (-not (Test-Path $Dest)) {
    New-Item -ItemType Directory -Path $Dest -Force | Out-Null
    Write-Host "[+] Created $Dest"
}

$start = Get-Date

# --- Transfer ---
if ($rsync) {
    Write-Host "[*] Using rsync (resumable, shows progress)..." -ForegroundColor Yellow
    # Trailing slash on source = copy contents into $Dest
    & rsync -avh --partial --progress "$src/" "$Dest/"
} else {
    Write-Host "[*] Using scp (no resume; will restart if the link drops)..." -ForegroundColor Yellow
    # -r recursive. Because $Dest already exists, copy the folder into its parent to avoid nesting.
    $parent = Split-Path $Dest -Parent
    & scp -r "$User@$RemoteHost`:$Remote" $parent
}

$mins = [math]::Round(((Get-Date) - $start).TotalMinutes, 2)

# --- Verify ---
Write-Host ""
Write-Host "=== Verification ===" -ForegroundColor Cyan
$pdfs = @(Get-ChildItem -Path $Dest -Filter *.pdf -File -ErrorAction SilentlyContinue)
$bytes = (Get-ChildItem -Path $Dest -File -Recurse -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
$manifest = Test-Path (Join-Path $Dest "_collection_manifest.tsv")

Write-Host ("PDFs downloaded : {0} (expected {1})" -f $pdfs.Count, $Expect)
Write-Host ("Total size      : {0:N0} MB" -f ($bytes/1MB))
Write-Host ("Manifest present: {0}" -f $manifest)
Write-Host ("Elapsed         : {0} min" -f $mins)

if ($pdfs.Count -eq $Expect) {
    Write-Host "`n[OK] Transfer complete and count matches." -ForegroundColor Green
} else {
    Write-Host "`n[!] Count mismatch - re-run this script; rsync will only fetch what's missing." -ForegroundColor Yellow
}

Write-Host "`nDone. Files are in: $Dest"
