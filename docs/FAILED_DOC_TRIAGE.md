# Failed Document Triage

Aggregate, read-only triage of the live OCR queue database, measured **2026-12-21**
against `/home/flak3dd/ocrdocs/data/app.db` with `scripts/triage_failed_docs.py`.
Only counts and fixed labels are reported: no filenames, original paths, raw text,
field values, raw job error strings, or per-document rows appear in the tool output
or in this report.

## Tool usage

```bash
# Base report: status/MIME/error-class counts, per-MIME cross-tab, integrity checks, unassigned count
python scripts/triage_failed_docs.py --db /home/flak3dd/ocrdocs/data/app.db

# Optional read-only header/tail inspection of the first N failed originals
python scripts/triage_failed_docs.py --sample-mime 5109 --json /tmp/triage_report.json
```

* Opens SQLite read-only (`file:...?mode=ro` URI plus `PRAGMA query_only=ON`); stdlib only.
* Maps job error strings to fixed regex classes and emits only the class labels.
* Document-level error class = the **latest errored failed job row** for that document,
  ordered by `(completed_at, started_at, id)`. Job-row counts are larger because 583
  failed documents carry 2–7 failed job rows (max 7).
* `--sample-mime N` opens the first N failed originals (ordered by document id) read-only
  and inspects the first 64 header bytes and last 1,024 tail bytes for magic and end
  markers / declared size. Paths and byte contents are never printed.
* `unassigned_documents` mirrors the server's derived identity grouping (exact
  `family|given|dob` buckets, consolidation, and identifier attachment of dob-less
  documents) using the latest extraction's field names only; the live API reports the
  same `unassignedByStatus` split (extracted 11,034, failed 5,109).

## 1. Corpus snapshot

| Metric | Count |
|---|---:|
| Documents | 16,511 |
| — extracted | 11,402 (69.1%) |
| — failed | 5,109 (30.9%) |
| Jobs | 17,953 |
| — completed | 11,643 |
| — failed | 6,310 |
| Extractions | 11,738 |
| Failed job rows attached to failed documents | 6,115 |
| Failed job rows attached to later-extracted documents | 195 |
| Unassigned documents — extracted | 11,034 |
| Unassigned documents — failed | 5,109 |
| Unassigned documents — total | 16,143 |

Failed documents are all unassigned by definition (no latest extraction). The
11,034 extracted-unassigned count matches the known baseline.

## 2. Failed documents by MIME × latest error class

| Declared MIME | Failed docs | `no_text_or_image` | `no_text_detected` | `decode_corrupt` | `decode_truncated` | `decode_frame_error` | `pdf_corrupt` | `pdf_password` | `docx_invalid` | `lease_expired` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `image/jpeg` | 2,406 | 2,225 | 47 | 123 | 11 | 0 | 0 | 0 | 0 | 0 |
| `image/png` | 2,359 | 2,108 | 108 | 134 | 9 | 0 | 0 | 0 | 0 | 0 |
| `image/webp` | 271 | 201 | 58 | 1 | 0 | 11 | 0 | 0 | 0 | 0 |
| `application/pdf` | 31 | 17 | 8 | 0 | 0 | 0 | 3 | 2 | 0 | 1 |
| `image/bmp` | 25 | 19 | 6 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `…wordprocessingml.document` (docx) | 17 | 7 | 0 | 0 | 0 | 0 | 0 | 0 | 10 | 0 |
| **Total** | **5,109** | **4,577** | **227** | **258** | **20** | **11** | **3** | **2** | **10** | **1** |

## 3. Coarse error classes and repair paths

Job-row totals sum to 6,310; latest-per-document totals sum to 5,109.

| Fixed class | Failed job rows | Failed docs (latest) | Regex signature (fixed fragments) | Suggested repair path |
|---|---:|---:|---|---|
| `no_text_or_image` | 4,956 | 4,577 | `no extractable text or usable image content` | Skip / review — OCR passes found no text and no usable image; prefer archive/junk over blind requeue |
| `decode_corrupt` | 827 | 258 | `broken data stream when reading image file`; `unrecognized data stream contents`; `broken png file`; `could not create decoder object` | PIL truncated-image load + re-save to clean PNG/JPEG on a copy; if tail intact, try alternate decoder/re-save, then requeue |
| `no_text_detected` | 315 | 227 | `no readable text detected` | Skip / review — image decoded but no readable text (photo/non-document) |
| `decode_truncated` | 65 | 20 | `image file is truncated`; `truncated file read` | PIL `ImageFile.LOAD_TRUNCATED_IMAGES` load/convert/re-save, then requeue |
| `decode_frame_error` | 51 | 11 | `failed to read next frame` | All WebP: extract first frame / re-save PNG, then requeue |
| `pdf_corrupt` | 11 | 3 | `pdfium: data format error` | Opportunistic: qpdf repair, `pdftotext`, or render-salvage; low volume |
| `pdf_password` | 7 | 2 | `pdfium: incorrect password error` | Not recoverable without password — exclude/skip |
| `docx_invalid` | 30 | 10 | `is not a word file` | ZIP/OOXML container is intact but rejected as Word; inspect content types/extract XML or convert via LibreOffice; otherwise exclude |
| `encoding_error` | 3 | 0 | `codec can't decode` | Job-only historical class; docs already carry a later latest class — no doc action |
| `timeout` | 11 | 0 | `pipeline exceeded … timeout` | Job-only historical class (retried later) — no doc action |
| `parked_resilience` | 33 | 0 | `parked for review by the resilience ladder` | Job-level parking; docs carry a later latest class — no doc action |
| `lease_expired` | 1 | 1 | `worker lease expired` | Infrastructure retry: requeue once (no file repair) |
| `other` | 0 | 0 | unmatched (count only) | Investigate only if nonzero |
| `no_job_row` / `no_job_error` | n/a | 0 / 0 | structural doc-level labels | None observed |

## 4. Original integrity check (`--sample-mime 5109`)

All 5,109 failed originals were inspected (read-only) and all 5,109 exist, are
non-empty, readable, and their header magic matches the declared MIME. Zero
`header_mismatch`, `declared_mime_unmapped`, `empty`, or `unreadable` files —
**unsupported or mislabelled formats are not the failure cause**.

| Declared MIME | Checked | Magic matches | `tail_ok` | `tail_truncated` |
|---|---:|---:|---:|---:|
| `image/jpeg` | 2,406 | 2,406 | 2,192 | 214 |
| `image/png` | 2,359 | 2,359 | 2,192 | 167 |
| `image/webp` | 271 | 271 | 270 | 1 |
| `application/pdf` | 31 | 31 | 28 | 3 |
| `image/bmp` | 25 | 25 | 25 | 0 |
| docx (`zip` magic) | 17 | 17 | 17 | 0 |
| **Total** | **5,109** | **5,109** | **4,724** | **385** |

`tail_truncated` = missing JPEG EOI / PNG IEND / PDF `%%EOF` / ZIP EOCD, or file
smaller than the WebP RIFF or BMP header declared size. Total truncated tails: 385
(7.5% of failed docs). By latest error class:

| Latest error class | Docs | `tail_ok` | `tail_truncated` |
|---|---:|---:|---:|
| `no_text_or_image` | 4,577 | 4,420 | 157 |
| `no_text_detected` | 227 | 224 | 3 |
| `decode_corrupt` | 258 | 56 | 202 |
| `decode_truncated` | 20 | 0 | 20 |
| `decode_frame_error` | 11 | 11 | 0 |
| `docx_invalid` | 10 | 10 | 0 |
| `pdf_corrupt` | 3 | 0 | 3 |
| `pdf_password` | 2 | 2 | 0 |
| `lease_expired` | 1 | 1 | 0 |
| **Total** | **5,109** | **4,724** | **385** |

## 5. Integrity and assignment checks

| Check | Count |
|---|---:|
| Failed documents with a latest_extraction_id (expected 0) | 0 |
| Failed documents without any job row (expected 0) | 0 |
| Failed jobs without error text (expected 0) | 0 |
| Failed job rows total | 6,310 |
| Failed job rows on non-failed (later-extracted) documents | 195 |
| Failed documents with 1 / 2 / 3 / 4 / 5 / 6 / 7 failed job rows | 4,526 / 260 / 235 / 79 / 7 / 1 / 1 |
| Unassigned documents: extracted / failed / total | 11,034 / 5,109 / 16,143 |

Of the 6,310 failed job rows, 6,115 belong to the 5,109 failed documents and 195 are
historical retries of documents that were later extracted successfully. 583 failed
documents have multiple failed job rows. Identified profiles with zero key identifiers
remain a separate concern outside this script.

## 6. Prioritized remediation

### P1 — Recoverable decode failures (289 docs; 5.7% of failed): repair, then requeue

* **Pool:** `decode_corrupt` 258 + `decode_truncated` 20 + `decode_frame_error` 11 =
  **289 documents** — all raster images: JPEG 134, PNG 143, WebP 12.
* **222 of 289 (76.8%) have truncated tails** (202 `decode_corrupt` + 20
  `decode_truncated`): best candidates for a PIL salvage pass
  (`ImageFile.LOAD_TRUNCATED_IMAGES = True`, load, convert, save a clean PNG/JPEG copy,
  never overwrite originals), then reprocess the repaired copy.
* **11 `decode_frame_error` docs are WebP with intact tails:** load the first frame and
  re-save PNG, then requeue.
* **56 `decode_corrupt` docs have intact tails** (missing end marker not the issue;
  corrupt stream): try an alternate decoder (OpenCV `imdecode` / ImageMagick) or PIL
  re-save; partial recoverability.
* **1 `lease_expired` doc:** pure infrastructure retry — requeue once, no file repair.
* **Do not requeue without repairing first:** 583 failed docs already have 2–7 failed job
  rows (e.g. 204 `decode_corrupt` docs failed 3× with the same decode error). Re-encode
  the repaired copy, then trigger the existing reprocess path.
* **Target (from project plan):** drain ≥ 70% of decode errors ≈ **≥ 203 of 289 docs**.
* **Optional low-yield bonus:** 160 `no_text_or_image` / `no_text_detected` docs also have
  truncated tails (157 + 3); include them in the same cheap PIL salvage batch only if
  convenient, since most already fail as no-text content.

### P2 — Opportunistic / low-volume (13 docs + 2 password-blocked)

* `pdf_corrupt` 3 (all `tail_truncated`): try qpdf repair, `pdftotext`, or page-render
  salvage; not counted in the 289 base estimate.
* `docx_invalid` 10: valid ZIP/OOXML container per magic/tail check but rejected as Word;
  inspect content types / extract document XML if present, or convert with LibreOffice;
  otherwise exclude.
* `pdf_password` 2 (`tail_ok`): encrypted; not recoverable without the password — skip/exclude.
* Job-only historical classes (`encoding_error` 3, `timeout` 11, `parked_resilience` 33):
  no doc-level action; their documents already carry a later latest class.

### P3 — Junk / skip-review (4,804 docs; 94.0% of failed)

* **`no_text_or_image` 4,577 + `no_text_detected` 227 = 4,804 documents.** All headers
  match declared MIME, files are readable/non-empty, and 4,644 (96.7%) pass the tail
  check — these decode structurally but yield no readable text (photo-like /
  non-document / blank content), not a format or decoder failure.
* By MIME: JPEG 2,272; PNG 2,216; WebP 259; BMP 25; PDF 25; DOCX 7.
* **Do not bulk requeue.** Archive/skip or sample a human/VLM review to confirm junk; only
  the 160 truncated-tail docs qualify for the optional P1 salvage batch.

### Estimated recoverable total

**~289 documents (5.7% of 5,109 failed)** from the P1 decode-repair pool, plus ≤ 3
opportunistic `pdf_corrupt` and 1 infrastructure-only retry. Even a full P1 recovery
leaves ~4,815–4,820 failed documents dominated by the 4,804 skip/review no-text docs.

## 7. Caveats

* Magic/tail inspection is a heuristic over header (64 B) and tail (1,024 B) bytes only:
  `tail_ok` does not guarantee internal stream integrity, `tail_truncated` does not
  guarantee successful salvage, and no OCR was run during triage.
* The triage script is strictly read-only and does not modify originals, jobs, or the
  database; repair/requeue is a separate operator step.
* Re-run `scripts/triage_failed_docs.py --sample-mime 5109` after remediation and expect
  `failed_documents_with_latest_extraction_id` / `failed_documents_without_job_row` to
  remain 0 while the decode classes and `tail_truncated` count drop.
