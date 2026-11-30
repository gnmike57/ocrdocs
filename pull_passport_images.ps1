<#
  pull_passport_images.ps1
  ------------------------
  Run this ON THE LENOVO (Windows). It downloads the passport-image archive
  from the gx10 over Tailscale, verifies it, and unpacks it onto the Lenovo's
  Desktop.

  The gx10 side prepares:
      /home/nick/passport_images_to_lenovo.tar.gz   (~95 MB, 137 unique images)
  produced by scanning the recovered OCR corpus for *passport* image files and
  collapsing byte-identical duplicates.

  Usage (from the folder you saved this script in):
      powershell -ExecutionPolicy Bypass -File .\pull_passport_images.ps1

  Optional overrides:
      -User         nick                                    # remote user on gx10
      -Host         gx10                                    # Tailscale MagicDNS name (or 100.67.13.78)
      -Remote       /home/nick/passport_images_to_lenovo.tar.gz
      -Dest         "$env:USERPROFILE\Desktop\passport_images_to_lenovo"
      -Expect       137                                     # expected image count after extraction
      -ExpectSha256 b54a3ec706ca912e665467325fb78c023586ae403e1eb0dc826b9e15695c75fd
      -KeepArchive                                          # keep the .tar.gz after extracting
#>

[CmdletBinding()]
param(
    [string]$User         = "nick",
    [string]$RemoteHost   = "gx10",
    [string]$Remote       = "/home/nick/passport_images_to_lenovo.tar.gz",
    [string]$Dest         = (Join-Path $env:USERPROFILE "Desktop\passport_images_to_lenovo"),
    [int]$Expect          = 137,
    [string]$ExpectSha256 = "b54a3ec706ca912e665467325fb78c023586ae403e1eb0dc826b9e15695c75fd",
    [switch]$KeepArchive
)

$ErrorActionPreference = "Stop"

$archiveName  = Split-Path $Remote -Leaf
$archiveLocal = Join-Path (Split-Path $Dest -Parent) $archiveName
$src          = "$User@$RemoteHost`:$Remote"

Write-Host "=== Passport-images pull: gx10 -> Lenovo ===" -ForegroundColor Cyan
Write-Host "Source : $src"
Write-Host "Archive: $archiveLocal"
Write-Host "Dest   : $Dest"
Write-Host ""

# --- Preflight: tooling ---
$scp = Get-Command scp -ErrorAction SilentlyContinue
if (-not $scp) {
    Write-Error "'scp' not found. Install the OpenSSH Client optional feature (Settings > Apps > Optional features) or run this inside WSL/Git-Bash."
    exit 1
}
$tar = Get-Command tar -ErrorAction SilentlyContinue
if (-not $tar) {
    Write-Error "'tar' not found. Windows 10 1803+ ships tar.exe; otherwise extract $archiveName manually."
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

$start = Get-Date

# --- Download the archive with scp ---
Write-Host "[*] Downloading $archiveName ... (scp; restarts if the link drops)" -ForegroundColor Yellow
& scp "$src" "$archiveLocal"
if ($LASTEXITCODE -ne 0) { Write-Error "scp failed. Re-run to retry."; exit 1 }

# --- Verify the archive hash + size ---
$hash   = (Get-FileHash -Algorithm SHA256 -Path $archiveLocal).Hash.ToLower()
$sizeMB = (Get-Item $archiveLocal).Length / 1MB
Write-Host ("[+] Downloaded {0:N1} MB, sha256 {1}" -f $sizeMB, $hash)
if ($ExpectSha256 -and ($hash -eq $ExpectSha256.ToLower())) {
    Write-Host "[OK] Archive hash matches." -ForegroundColor Green
} elseif ($ExpectSha256) {
    Write-Warning "Archive hash MISMATCH: expected $ExpectSha256. The gx10 file may have changed; re-check before trusting the contents."
}

# --- Extract onto the Desktop (archive has a single top-level folder) ---
$parent = Split-Path $Dest -Parent
New-Item -ItemType Directory -Path $parent -Force | Out-Null
Write-Host "[*] Extracting into $parent ..." -ForegroundColor Yellow
& tar -xzf "$archiveLocal" -C "$parent"
if ($LASTEXITCODE -ne 0) { Write-Error "tar extraction failed."; exit 1 }

# --- Verify the extracted image count ---
$imgs  = @(Get-ChildItem -Path $Dest -File -Recurse -ErrorAction SilentlyContinue)
$bytes = ($imgs | Measure-Object -Property Length -Sum).Sum
$mins  = [math]::Round(((Get-Date) - $start).TotalMinutes, 2)

Write-Host ""
Write-Host "=== Verification ===" -ForegroundColor Cyan
Write-Host ("Images extracted : {0} (expected {1})" -f $imgs.Count, $Expect)
Write-Host ("Total size       : {0:N0} MB" -f ($bytes/1MB))
Write-Host ("Elapsed          : {0} min" -f $mins)

if ($imgs.Count -eq $Expect) {
    Write-Host "`n[OK] Transfer complete and count matches." -ForegroundColor Green
} else {
    Write-Host "`n[!] Count mismatch - re-run this script; scp will re-fetch the archive." -ForegroundColor Yellow
}

if (-not $KeepArchive -and (Test-Path $archiveLocal)) {
    Remove-Item $archiveLocal -Force -ErrorAction SilentlyContinue
    Write-Host "[*] Removed the temporary archive (use -KeepArchive to keep it)."
}

Write-Host "`nDone. Images are in: $Dest"
