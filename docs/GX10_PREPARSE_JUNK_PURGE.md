# GX10 pre-parse junk folder purge (2026-12-23)

Explicit operator approval: permanently delete the legacy pre-parse junk
folders under `/home/nick/ocr` on the GX10. Read-only pre-checks confirmed:

- **0** rows in `/home/flak3dd/ocrdocs/data/app.db` (`documents.original_path`)
  referenced any of the four folders.
- **0** symbolic links or non-regular files (nested `__pycache__` directory
  removed after its files).
- No active pre-parse, queue-watcher, or requeue process was running.
- The files were unrecognised types / macOS resource forks and program files
  (`.js`, `._*`), failed archive extractions, or pre-parse `reason=error`
  quarantines (PNG/JPEG/WebP/PDF + JSONL manifest). The four folders are
  separate from the OCRDocs `data/quarantine` media purge and from the live
  OCR queue.

## Deleted (permanent unlink)

| Folder | Files | Bytes | Dominant contents |
|---|---:|---:|---|
| `/home/nick/ocr/queued.unsupported` | 65,487 | 25,475,065,983 | `.js`, macOS AppleDouble (`._*`), `__pycache__` |
| `/home/nick/ocr/rework.unsupported` | 19,284 | 33,490,113,738 | extensionless, `.js`, `.text`, `.dll`, `.zst` |
| `/home/nick/ocr/quarantine_error` | 296 | 1,283,388,246 | PNG 143, JPEG 135, WebP 12, PDF 5, JSONL manifest 1 |
| `/home/nick/ocr/rework.failed` | 389 | 2,027,443,273 | `.gz` 337, `.zip` 38, `.rar` 7, `.7z` 5, `.msix` 1, `.tar` 1 |
| **Total** | **85,456** | **62,276,011,240 (~58.0 GiB / 62.3 GB)** | |

## Post-purge verification

- All four folders contain **0 files** (empty directories left in place,
  together ~4.2 MB of filesystem directory entries).
- `df` on `/home/nick/ocr`: available space increased to **2.2 TB** (39% used).
- Live `ocr.local` `/api/health`: `status=ok`, `data.status=ok`, warnings `[]`,
  build `efe91967f022242c66a08f2e0b78e7e861040ff5`.
- OCR queue unchanged: 14,966 jobs (9,795 completed, 5,171 failed), 0 queued,
  0 processing.
- Not touched: `/home/nick/ocr/parsed`, `/home/nick/ocr/queued`,
  `/home/nick/ocr/rework`, OCRDocs `data/` backups, headshot/rear-licence
  sidecars, or the three retained quarantine move manifests.
