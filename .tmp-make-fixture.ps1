$ErrorActionPreference = 'Stop'
$root = 'C:\Users\lnxzf\Desktop\projects\ocrdocs\.tmp-bulktest'
if (Test-Path $root) { Remove-Item -Recurse -Force $root }
New-Item -ItemType Directory -Force -Path "$root\queued", "$root\parsed" | Out-Null
$fx = Join-Path $root 'fixture'
New-Item -ItemType Directory -Force -Path "$fx\sub1", "$fx\sub2\deep" | Out-Null

# Real PDF header so verifyContent's signature check passes.
$pdfA = "%PDF-1.4" + [char]10 + "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj" + [char]10 + "trailer<</Root 1 0 R>>" + [char]10 + "%%EOF" + [char]10 + ("% padding A" * 200)
$pdfB = "%PDF-1.4" + [char]10 + "2 0 obj<</Type/Pages/Kids[3 0 R]>>endobj" + [char]10 + "trailer<</Root 1 0 R>>" + [char]10 + "%%EOF" + [char]10 + ("% padding B" * 200)
Set-Content -Path "$fx\alpha.pdf"        -Value $pdfA -Encoding ascii -NoNewline
Set-Content -Path "$fx\sub1\beta.pdf"    -Value $pdfB -Encoding ascii -NoNewline
Set-Content -Path "$fx\sub2\dup.pdf"     -Value $pdfA -Encoding ascii -NoNewline   # duplicate content of alpha
Set-Content -Path "$fx\sub2\deep\gamma.txt" -Value ("Account 1234-5678 BSB 063-000 ABN 51 824 753 556 " + ("lorem ipsum dolor sit amet " * 40)) -Encoding ascii
Set-Content -Path "$fx\sub1\note.json"   -Value '{"name":"batch test","value":1,"note":"padding padding padding padding padding padding padding"}' -Encoding ascii
Set-Content -Path "$fx\junk.doc"         -Value ('legacy office binary ' * 20) -Encoding ascii   # must be quarantined (unsupported)
Set-Content -Path "$fx\tiny.pdf"         -Value 'x' -Encoding ascii                              # must be purged (<=2KB / bad magic)

Write-Output '=== FIXTURE ==='
Get-ChildItem -Recurse -File $fx | ForEach-Object { $_.FullName.Substring($fx.Length + 1).PadRight(28) + $_.Length }
