# Unassigned Queue Image Cleanup Plan

Date: 2026-12-21 (dry-runs 2026-12-22; Stages 1, 2A, and 2B executed 2026-12-22)
Status: **EXECUTED — Stages 1, 2A, and 2B applied back-to-back after all dry-run gates passed; quarantined originals and thumbnails were permanently purged on 2026-12-22 after explicit operator approval (see §14). Only the restricted move manifests and SQLite backups remain.**
Scope: The Identities tab **Unassigned Queue** (`unassigned` API total started at **16,393**), not the OCR job queue.
Authority for this document: read-only SQLite (`mode=ro`, `PRAGMA query_only=ON`) and GET API requests for the audit/dry-runs; apply ran in a maintenance window with services stopped, using frozen manifests and verified SQLite backups. No patient-level rows, filenames, ids, raw text, or field values are included here; only aggregate counts and fixed labels.

## 1. Recommendation

> Historical pre-approval recommendation: all three image cleanup stages (1, 2A, and 2B) were subsequently executed back-to-back per operator directive — see 1.1 for actual outcome.

Run a **staged, quarantine-first, full-document cleanup** with an explicit dry-run gate before every apply step:

1. **Stage 1 (recommended first approval): delete confirmed-irrelevant queue images**
   - **1,272 images / 1,153,758,340 bytes (~1.07 GiB)**.
   - Evidence: second-look VLM (`ai_verified.jsonl`, `confirmed=true`) on the 2026-09-19 upload batch.
   - No overlap with headshot/rear-licence sidecar references, `corpus_reconciliation`, `identifier_bboxes`, approved/corrected fields, or Medicare sources.
2. **Stage 2A (optional second approval): remove extracted images that yielded zero structured fields**
   - **1,053 images / 770,359,919 bytes (~0.72 GiB)**, excluding confirmed-irrelevant and sidecar-protected docs.
   - All are already OCR'd (`status='extracted'`) but have **zero non-empty structured fields** in the latest extraction.
   - Dry-run passed on 2026-12-22; applied back-to-back per operator directive (see 1.1).
3. **Stage 2B and all other queue content**
   - **633 extracted images with at least one structured field / 460,372,026 bytes** — originally designated HOLD; subsequently included and applied back-to-back per operator directive (see 1.1).
   - **4,070 other failed images / 3,092,772,365 bytes** — mixed evidence; do not delete in this plan.
   - **71 sidecar-protected queue docs** — never selectable by this plan.
   - **Extracted PDFs and non-image docs** — out of image scope; separate decision required.

Stage 1 + Stage 2A would remove **2,325 images / 1,924,118,259 bytes (~1.79 GiB)** and reduce the queue total from 16,393 to 14,068.
Deleting all non-sidecar extracted images plus Stage 1 (Stage 1 + Stage 2A + 2B) would remove **2,958 images / 2,384,490,285 bytes (~2.22 GiB)** and reduce the queue to 13,435; this is listed only as an explicit high-risk option, not recommended for blind approval.

**Cleanup semantics:** use full document cleanup (quarantine originals/thumbnails, then remove the document row and all DB dependencies/audit rows) rather than file-only deletion. File-only deletion would leave queue rows pointing at missing originals and break previews, retries, and evidence checks. During the staged cleanup no permanent deletion happened: files moved to quarantine on the same filesystem with restricted manifests and rollback paths. A later explicit operator-approved permanent purge removed the quarantined media (§14).

### 1.1 Execution outcome (2026-12-22)

Per operator directive, all three cleanup stages were executed back-to-back. Each stage had its own fresh dry-run (all gates passed), frozen manifest + queue snapshot, verified SQLite backup, services-stopped offline apply (`--offline-maintenance`), post-apply DB/file gates, service restart, and `/api/health` + queue API verification.

| Stage | Docs | Originals bytes | Thumbs / bytes | Files moved to quarantine | Queue after apply | Backup (documents / integrity) |
|---|---:|---:|---:|---:|---:|---|
| Stage 1 | 1,272 | 1,153,758,340 | 1,272 / 5,023,070 | 2,544 | 15,121 | `queue-image-cleanup-stage1-20261221-211441.db` (16,668 / ok) |
| Stage 2A | 1,053 | 770,359,919 | 837 / 3,424,658 | 1,890 | 14,068 | `queue-image-cleanup-stage2a-20261221-211549.db` (15,396 / ok) |
| Stage 2B | 633 | 460,372,026 | 359 / 1,463,146 | 992 | 13,435 | `queue-image-cleanup-stage2b-20261221-211646.db` (14,343 / ok) |
| **Total** | **2,958** | **2,384,490,285** | **2,468 / 9,910,874** | **5,426** | **13,435** | 3 backups, all `integrity=ok` |

Removed DB rows across all stages: documents 2,958; extractions 1,800; fields 176,205; jobs 3,094; `corpus_reconciliation` 185; `critical_field_audit` 3,667; `identifier_garbage_audit` 2,443; `broker_purge_audit` 59,308; `identifier_bboxes` 0; `portraits` 0. Protected metrics remained unchanged: sidecar tree hash unchanged, 71 protected queue docs untouched, 42 pre-existing orphan audit rows preserved, FK baseline 4, Medicare tables unchanged. All 5,426 quarantined files verify by size/SHA-256 journal and their source paths are absent; quarantine contains 2,958 originals + 2,468 thumbnails (2,394,401,159 bytes including thumbnails). No permanent purge was performed.

## 2. Queue Legitimacy Verification (Read-Only)

### 2.1 Identity and reconciliation

| Check | Result |
|---|---:|
| API Unassigned Queue total | **16,393** |
| Queue IDs missing from DB | **0** |
| Total DB documents | **16,668** |
| Assigned documents (excluded from queue) | **275** |
| Queue status split | **11,087 extracted / 5,306 failed** |
| Jobs (global) | **18,060 total: 11,567 completed, 6,493 failed, 0 queued, 0 processing** |
| Original files present | **16,668 / 16,668** |
| Distinct non-empty content hashes / duplicate hash groups | **16,668 / 0** |
| Stored hash matches current file bytes | **16,254 match / 414 mismatch** (see caveat 2.3) |
| Queue docs with approved or corrected fields | **0** |
| `PRAGMA integrity_check` | **ok** |
| `PRAGMA foreign_key_check` | **4 pre-existing rows** (baseline; must not increase) |

The queue is a real, internally consistent document population: every queue ID resolves to a DB document and an existing original file; all hashes are populated and distinct; there are no queued/processing jobs; the queue equals DB total minus the 275 assigned documents. It is not wholly junk: 11,087 docs already have extraction records, and only evidence-confirmed subsets are proposed for deletion.

### 2.2 Queue composition

| Segment | Docs | Bytes | Notes |
|---|---:|---:|---|
| Images — all | 7,064 | 5,515,654,353 | 1,806 extracted / 5,258 failed |
| Images — extracted | 1,806 | 1,430,545,056 | Latest extraction + fields present |
| Images — failed | 5,258 | 4,085,109,297 | No latest extraction |
| PDFs — all | 2,295 | 2,005,082,131 | 2,264 extracted / 31 failed |
| Non-image, non-PDF — all | 7,034 | 1,153,259,820 | 7,017 extracted / 17 failed (DOCX) |
| **Queue total** | **16,393** | **8,673,996,304** | ~8.08 GiB |

Queue MIME breakdown:
- Images: JPEG 3,743; PNG 2,888; WebP 396; BMP 35; TIFF 2.
- PDFs: 2,295.
- Other: text 2,923; XML 2,749; JSON 1,161; DOCX 152; RTF 49.

Upload provenance (queue):
- 2026-09-18: 1; 2026-09-19: 14,379; 2026-09-25: 7; 2026-10-05: 1,756; 2026-12-20: 250.
- Bootstrap bulk upload is 2026-09-19 (87.7% of the queue).
- Storage roots (all queue originals live under these): `/home/nick/ocr/parsed` (16,134 docs / 8,654,648,268 B), `/home/flak3dd/ocrdocs/storage` (258 / 19,342,362 B), `/home/flak3dd/src/facefusion` (1 / 5,674 B).

Failed image latest-error classes: `no_text_or_image` 4,695; `no_text_detected` 274; `decode_corrupt` 258; `decode_truncated` 20; `decode_frame_error` 11. Failed PDF 31; failed DOCX 17.

### 2.3 Hashes and known drift

- All 16,668 originals exist; zero missing files.
- **414 stored `content_hash` mismatches** across the full DB (404 in queue: 66 extracted images + 338 failed images), all `image/jpeg`, all uploaded 2026-09-19, with mtimes concentrated on **2026-10-03 05:51:56–05:52:31 UTC**.
- This matches the previously documented EXIF-orientation bake that rewrote originals in place (`docs/IMAGE_DUPLICATES_REVIEW.md`; note that historical note quotes 415, current live count is 414).
- **Rule:** delete by `document["id"]` / `original_path` membership, never by stored-hash equality. Dry-run must record current SHA-256 per file and **fail closed** on mismatches outside the known EXIF-bake window.
- 34 failed queue images are exactly 65,536 bytes (known truncated-upload signature), 21 of them in Stage 1. They are not deleted by hash heuristics.
- Historical perceptual duplicate review (357 groups / 925 docs) is not re-run and is not used as deletion evidence here.

## 3. Survey / VLM Evidence Reconciliation

Source artifacts on the live host: `/home/flak3dd/gates_survey/survey.json`, `ai_labels.jsonl`, `ai_verified.jsonl`. Evidence is dated 2026-09-21 and only covers the 2026-09-19 batch; later uploads (1,756 on 2026-10-05 and 250 on 2026-12-20) have **zero** survey/VLM coverage.

| Evidence artifact | Total rows | Present in DB | Missing from current DB | Queue-present |
|---|---:|---:|---:|---:|
| `survey.json` | 7,814 | 7,757 | 57 | 7,526 |
| `ai_labels.jsonl` | 5,459 | 5,447 | 12 | 5,413 |
| `ai_verified.jsonl` | 1,623 | 1,623 | 0 | 1,623 |

`ai_verified.jsonl`: **1,284 confirmed irrelevant / 339 not confirmed**. Every confirmed ID still exists in the current queue. Stage 1 uses only confirmed-irrelevant **images** (1,272); the remaining 12 are PDFs held separately.

AI triage semantics (`scripts/corpus_ai_triage.py`):
- First pass “fails” only when confidently `photo`/`blank`, `contains_readable_text=false`, confidence ≥ 0.85.
- Second look confirms only when `contains_paperwork=false`, `contains_readable_text=false`, confidence ≥ 0.85.
- First-pass labels without second-look confirmation are **not sufficient** for deletion.

Reported disagreement/shortfall rows (57 survey, 12 label IDs absent from DB) are historical residue and must be ignored, not resurrected. Evidence files must be frozen by SHA-256 in the dry-run manifest and re-validated against live IDs at apply time.

## 4. Proposed Candidate Buckets

### 4.1 Stage 1 — Confirmed irrelevant images (recommended first approval)

**1,272 docs / 1,153,758,340 bytes / 5,023,070 thumbnail bytes**

| Dimension | Breakdown |
|---|---|
| Status | Failed 1,188 / 992,336,932 B; extracted 84 / 161,421,408 B |
| MIME | JPEG 862; PNG 333; WebP 73; BMP 4 |
| Upload date | 2026-09-19: 1,272 |
| Thumbnails | 1,272 files / 1,272 docs / 5,023,070 B |
| Headshot/rear sidecar refs (all files) | **0** |
| Approved/corrected fields | **0** |
| `identifier_bboxes` refs | **0** |
| `corpus_reconciliation` rows | **0** |
| Extractions / fields | 84 / 8,323 |
| Jobs | 1,344 |
| Audit rows | critical 231; identifier_garbage 154; broker_purge 2,856 |
| Hash mismatches | 135 (known EXIF-bake window) |
| Failed error mix | `no_text_or_image` 1,173; `no_text_detected` 15 |
| Extracted quality mix | empty zero-signal 67; fields-empty raw-text 15; few-fields/low-text 1; one-field/low-text 1 |

Optional non-image evidence-confirmed siblings, **held unless separately approved**:
- **12 PDFs / 9,905,015 B** (11 failed / 9,860,071 B; 1 extracted / 44,944 B; 99 fields; 23 jobs; audit critical 3 / garbage 2 / broker 34; 12 thumbs / 1,732 B).
- Together with those PDFs, all confirmed-irrelevant docs = 1,284 / 1,163,663,355 B.

### 4.2 Stage 2A — Extracted images with zero structured fields (optional second approval)

Criteria: `status='extracted'`, MIME `image/*`, not VLM-confirmed, not in any sidecar-inclusive protected set, and latest extraction has zero non-empty field values (`corrected_value` if non-empty else `field_value`).

**1,053 docs / 770,359,919 bytes / 3,424,658 thumbnail bytes**

| Dimension | Breakdown |
|---|---|
| Status | Extracted 1,053 |
| MIME | JPEG 624; PNG 352; WebP 69; BMP 7; TIFF 1 |
| Upload date | 2026-09-19: 837; 2026-10-05: 171; 2026-12-20: 45 |
| Sub-quality | empty zero-signal 446 / 350,120,580 B; fields-empty raw-text 607 / 420,239,339 B |
| Thumbnails | 837 files / 837 docs / 3,424,658 B |
| Sidecar refs (all files) | **0** |
| Approved/corrected fields | **0** |
| Extractions / fields | 1,053 / 104,532 |
| Jobs | 1,077 |
| Audit rows | critical 2,439; identifier_garbage 1,626; broker_purge 35,802 |
| `corpus_reconciliation` rows | **0** |
| `identifier_bboxes` refs | **0** |

These are already OCR'd but produced no structured field signal. Sample review of raw-text-only cases is still required before apply.

### 4.3 Stage 2B — Extracted images with at least one structured field (HOLD, review only)

**633 docs / 460,372,026 bytes / 359 thumbnail files / 1,463,146 B** (not confirmed, not sidecar-protected)

| Quality | Docs | Bytes |
|---|---:|---:|
| Substantive extraction | 207 | 160,254,872 |
| Sparse fields | 324 | 237,440,547 |
| One-field low text | 52 | 24,716,358 |
| Few fields low text | 50 | 37,960,249 |

Dependencies: extractions 663; fields 63,350; jobs 673; audit critical 997 / garbage 663 / broker 20,650; `corpus_reconciliation` 185; sidecar refs 0.
This is useful source evidence with structured fields; **do not auto-delete**. Only consider after explicit operator review and a separate dry-run.

### 4.4 Complete image-only accounting

| Bucket | Docs | Bytes | Disposition |
|---|---:|---:|---|
| Stage 1 — confirmed irrelevant images | 1,272 | 1,153,758,340 | Approve for dry-run/apply |
| Stage 2A — zero-structured-field extracted images | 1,053 | 770,359,919 | Optional second stage |
| Stage 2B — positive-field extracted images | 633 | 460,372,026 | Hold / review |
| Sidecar-protected extracted images | 36 | (inside sidecar-protected 71) | Hold |
| Failed images remaining (not confirmed) | 4,070 | 3,092,772,365 | Hold / review |
| **Queue images total** | **7,064** | **5,515,654,353** | Reconciles |

Failed-images-remaining breakdown (4,070 / 3,092,772,365 B):

| Sub-bucket | Docs | Bytes |
|---|---:|---:|
| VLM not confirmed (339 total includes PDFs; image subset) | 316 | 285,652,600 |
| VLM first-pass document/handwritten/screenshot | 598 | 99,617,126 |
| VLM first-pass photo/blank/other, non-failing | 2,357 | 1,280,483,481 |
| VLM error | 3 | 326,598 |
| Not surveyed (59 from 2026-10-05; 197 from 2026-12-20) | 256 | 30,897,542 |
| Survey-only: decode error (`decode_corrupt` 258, `decode_frame_error` 11, `decode_truncated` 20) | 289 | 1,246,721,406 |
| Survey-only: has matches | 6 | 1,483,465 |
| Survey-only: poor text | 234 | 146,355,072 |
| Survey-only: would clear if printed | 11 | 1,235,075 |

Notes:
- The 2,357 “non-failing” photo/blank/other first-pass labels are **not** deletion evidence; they need second-look VLM reclassification.
- The 289 decode-error images are large and potentially repairable; repair/review first.
- The 256 not-surveyed images are recent uploads; survey before any decision.
- Two failed images are sidecar-protected and remain inside the hold set.

## 5. Protected Sets and Dependency Audit

### 5.1 Sidecar-inclusive protection (all files, including backups)

Scanned every regular file under `data/headshots` (116 files) and `data/rear_licences` (119 files) = **235 files at dry-run time**, including JSONL sidecars, backup files, and assets; extracted document UUID tokens and intersected with current DB IDs. This protected **138 current DB docs in total** (assigned + queue), of which **71 are in the unassigned queue**.

- **Active JSONL sidecars**: 49 queue docs (15 headshot + 34 rear).
- **All sidecar files incl. backups**: **71 queue docs** (22 extra backup-only refs: 2 extracted images + 20 PDFs).
- Breakdown of the 71 protected queue docs:
  - 36 extracted images (31 JPEG, 4 PNG, 1 BMP): 13 substantive, 16 few-fields, 5 one-field, 2 sparse.
  - 2 failed images (PNG).
  - 32 extracted PDFs.
  - 1 extracted DOCX.
- **0** of the 1,272 Stage-1 confirmed images are in this protected set; **0** of active/all sidecar docs are confirmed irrelevant.
- **Rule:** exclude all 71 queue docs from all candidate buckets; leave every headshot/rear asset and sidecar file untouched. The earlier active-JSONL-only set (49 queue docs) would have missed 2 extracted images referenced only by backup sidecars.

### 5.2 Thumbnails

- 7,607 thumbnail files total: 7,469 `.webp`, 133 `.jpg`, 4 `.png`, 1 `.jpeg`; 7,607 distinct document-ID stems.
- 7,238 queue docs have thumbnails; 231 assigned docs have thumbnails; 138 orphan thumbnail stems do not match any current document.
- Stage 1 requires moving 1,272 thumbnail files (all extensions) for target docs; Stage 2A requires 837.
- **Rule:** delete/quarantine only thumbnails whose stem is a selected document ID and extension set is known; never touch assigned docs' thumbnails or the 138 orphan stems.

### 5.3 DB references and FK baseline

- `documents`: 16,668.
- `extractions`: 11,653 (FK `ON DELETE CASCADE` to documents).
- `fields`: 1,148,304 (FK `ON DELETE CASCADE` to extractions).
- `jobs`: 18,060 (FK `ON DELETE CASCADE` to documents).
- `corpus_reconciliation`: 1,385 (no FK; explicit delete by `document_id`).
- `identifier_bboxes`: 116 rows across 116 assigned documents; **0 queue docs**.
- Audit tables (no FKs; explicit cleanup):
  - `critical_field_audit`: 28,395 total; 28,391 match a field via `field_id`; **4 orphan rows**.
  - `identifier_garbage_audit`: 18,951 total; 18,948 match a field; **3 orphan rows**.
  - `broker_purge_audit`: 383,860 total; 383,825 match a field; **35 orphan rows**.
  - **42 pre-existing orphan audit rows remain untouched.**
- `portraits`: 0; `medicare_afterpay_use`: 0; `users`: 0; `medicare_patient_sources`: 4,841 distinct source strings, **0 matches** to document filename/path/stem; not a protection dependency.
- 0 approved or corrected fields in the entire queue.

### 5.4 Projected DB/artifact deltas

| Scope | Docs | Originals bytes | Extractions | Fields | Jobs | Critical audit | Garbage audit | Broker audit | Recon rows | Thumbs files / bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Stage 1 | 1,272 | 1,153,758,340 | 84 | 8,323 | 1,344 | 231 | 154 | 2,856 | 0 | 1,272 / 5,023,070 |
| Stage 2A | 1,053 | 770,359,919 | 1,053 | 104,532 | 1,077 | 2,439 | 1,626 | 35,802 | 0 | 837 / 3,424,658 |
| Stage 1 + 2A | 2,325 | 1,924,118,259 | 1,137 | 112,855 | 2,421 | 2,670 | 1,780 | 38,658 | 0 | 2,109 / 8,447,728 |
| Stage 2B (hold) | 633 | 460,372,026 | 663 | 63,350 | 673 | 997 | 663 | 20,650 | 185 | 359 / 1,463,146 |
| Stage 1 + 2A + 2B (max image scope) | 2,958 | 2,384,490,285 | 1,800 | 176,205 | 3,094 | 3,667 | 2,443 | 59,308 | 185 | 2,468 / 9,910,874 |

Existing `scripts/delete_identity_documents.py` is **not sufficient** for this cleanup: it does not cover all sidecar files, non-`.webp` thumbnails, `identifier_bboxes`, or the audit tables, and it deletes rather than quarantines. The dedicated cleanup tool is now implemented as `scripts/queue_image_cleanup.py`; it has not been run with `--apply` against live data.

## 6. Scope Decisions Applied

Operator directive selected all remaining cleanup stages back-to-back; the execution used:

1. **Cleanup semantics:** full document cleanup + quarantine (not file-only removal).
2. **Stage 1 scope:** images only (1,272 docs / 1,153,758,340 B); the 12 confirmed-irrelevant PDFs were left untouched.
3. **Stage 2 scope:** Stage 2A (1,053 zero-field extracted images) and Stage 2B (633 positive-field extracted images) both applied after their own dry-run gates passed; 4,070 non-confirmed failed images were left untouched.
4. **Non-image docs:** extracted PDFs and non-image docs kept out of scope.
5. **Quarantine retention:** quarantine folders retained; no permanent purge performed (requires future explicit approval after retention review).
6. **Sidecar-protected docs:** all 71 remain held; shared headshot/rear assets and sidecar files untouched.

## 7. Dry-Run-First Cleanup Tool

Implemented script: `scripts/queue_image_cleanup.py` (tests: `tests/python/test_queue_image_cleanup.py`, 12 passed). Default mode is dry-run; stages are `stage1`, `stage2a`, and `stage2b`. `--apply` requires a frozen manifest plus explicit `--maintenance-confirmed`; `--offline-maintenance` with `--queue-ids` snapshot supports apply while the API/worker services are stopped. Apply consumes only the frozen manifest, verifies it against live state, backs up SQLite, quarantines files with a journal, and deletes rows in one transaction with exact row-count assertions; on move/DB failure it restores files and rolls back the transaction. Frontend/runtime code was not changed and the live app build remains `adac2b8`.

### 7.1 Selection manifest

- Frozen JSONL manifest created in dry-run (local only, mode `0600`, gitignored, never printed/logged with filenames or paths): one metadata line (`meta`) plus one `document` entry per selected document containing document ID, status, MIME, size, original path (restricted), stored hash, current SHA-256, mtime, thumbnail paths/sizes/hashes, expected dependency counts. The document-entry hash is stored in the metadata line, and the full-file SHA-256 is reported by dry-run.
- Selection is recomputed from the live DB/evidence at dry-run time and pinned by manifest SHA-256; `--apply` consumes only the frozen manifest and aborts on any mismatch.
- Aggregate-only stdout/report JSON (counts, bytes, fixed labels, pass/fail gates). No patient names, DOBs, Medicare numbers, source filenames, or raw field values in chat/docs/commits.

### 7.2 Pre-flight gates (all fail-closed)

1. **Service/quiescence:** `GET /api/health` reports `status=ok`; jobs `queued=0`, `processing=0`; no uploads/writers during apply; maintenance window approved.
2. **Identity/count:** queue API total = 16,393; all selected IDs in queue; none in assigned (275); status/MIME counts match this plan; DB backup/snapshot exists and `integrity_check=ok`.
3. **Protected references:** selected IDs intersect sidecar-inclusive union = 0; `identifier_bboxes` = 0; approved/corrected fields = 0; `portraits` = 0; Medicare refs unchanged.
4. **Evidence:** Stage 1 IDs must be in frozen `ai_verified.jsonl` with `confirmed=true`; verify frozen SHA-256 of survey/VLM files; Stage 2A criteria computed from current DB with zero non-empty field values; no first-pass-only candidate.
5. **File paths:** every selected original exists, is regular (not symlink), under one of the three allowed roots, and matches the manifest size/SHA-256; quarantine target is on the same filesystem, outside source roots, writable, and has sufficient free space; record current SHA-256.
6. **Hash drift:** allow stored-hash mismatch only for known EXIF-bake signature (2026-09-19 upload, JPEG, mtime in 2026-10-03 05:51:56–05:52:31 UTC ± tolerance); any other mismatch aborts. Never require stored hash equality for selection.
7. **Dependency arithmetic:** expected counts for extractions, fields, jobs, audit rows, `corpus_reconciliation`, thumbnails, sidecar refs; audit rows matched only by `field_id` join; 42 orphan audit rows must remain untouched.
8. **FK baseline:** `PRAGMA foreign_key_check` row count must be 4; no baseline FK row may reference a selected document ID.
9. **Backup:** SQLite backup (`data/backups/queue-image-cleanup-<stage>-<timestamp>.db`), record SHA-256, verify restore-readiness with read-only open; record sidecar tree checksum and assert it is unchanged after apply. Disk free space confirmed (~2 TB available).

### 7.3 Dry-run output

- Aggregate report: selected count/bytes, MIME/status/upload distributions, all projected DB/artifact deltas, protected-set intersections (all zero), files under allowed roots, hash-match/mismatch counts, known-window exceptions, quarantine path plan, manifest SHA-256.
- No DB/file writes; dry-run and apply use identical manifest format so the apply checks are deterministic.
- The tool gates on expected counts when passed (`--expected-docs`, `--expected-bytes`, `--expected-queue-total`, `--expected-fk-baseline`) and writes no manifest if any gate fails.

### 7.4 Live dry-run result (pre-apply baseline, 2026-12-22; no live data changed at that time)

The initial baseline dry-runs passed every gate (`overall_ok: true`) for Stage 1, Stage 2A, and Stage 2B. Fresh pre-apply dry-runs were then run sequentially immediately before each apply (Stage 1 manifest SHA-256 `0053920d827536fe4769445bebbf76f86443f920206c80fb4981c7a1c2bb6961`; Stage 2A `69cd803be885051921d8a7f63bb91cb95f85b49149ae041e298dff041ec6dfa9`; Stage 2B `d61642d4ed0884ac53b708ad270987104462090d4a76468339f94d874e97a6f4`). The Stage 2B baseline dry-run confirmed 633 docs / 460,372,026 bytes, 359 thumbnails / 1,463,146 bytes, 663 extractions, 63,350 fields, 673 jobs, 185 reconciliation rows, audit rows 997 / 663 / 20,650, hash match 621 / known EXIF 12 / unexpected 0, and all gates passing. Restricted manifests and queue snapshots remain mode `0600` on the host `/tmp` only (not copied into the repo; regenerate if `/tmp` is cleared):

| Check | Stage 1 baseline | Stage 2A baseline | Stage 2B baseline |
|---|---:|---:|---:|
| Selection docs / bytes | **1,272 / 1,153,758,340** | **1,053 / 770,359,919** | **633 / 460,372,026** |
| MIME | JPEG 862; PNG 333; WebP 73; BMP 4 | JPEG 624; PNG 352; WebP 69; BMP 7; TIFF 1 | JPEG 421; PNG 161; WebP 48; BMP 2; TIFF 1 |
| Status | Failed 1,188; extracted 84 | Extracted 1,053 | Extracted 633 |
| Uploads | 2026-09-19: 1,272 | 2026-09-19: 837; 2026-10-05: 171; 2026-12-20: 45 | 2026-09-19: 360; 2026-10-05: 265; 2026-12-20: 8 |
| Thumbnails / bytes | 1,272 / 5,023,070 | 837 / 3,424,658 | 359 / 1,463,146 |
| Extractions / fields / jobs | 84 / 8,323 / 1,344 | 1,053 / 104,532 / 1,077 | 663 / 63,350 / 673 |
| Audit rows (critical / garbage / broker) | 231 / 154 / 2,856 | 2,439 / 1,626 / 35,802 | 997 / 663 / 20,650 |
| `corpus_reconciliation` / `identifier_bboxes` / `portraits` | 0 / 0 / 0 | 0 / 0 / 0 | 185 / 0 / 0 |
| Hash match / known EXIF mismatch / unexpected | 1,137 / 135 / **0** | 1,023 / 30 / **0** | 621 / 12 / **0** |
| Sidecar-protected selected | 0 | 0 | 0 |
| Protected sidecar queue docs / files | 71 / 235 | 71 / 235 | 71 / 235 |
| Queue API total / DB documents | 16,393 / 16,668 | 16,393 / 16,668 | 16,393 / 16,668 |
| `foreign_key_check` baseline | 4 | 4 | 4 |
| Overall gates | **all pass** | **all pass** | **all pass** |

Shared baseline facts: evidence file SHA-256 `519f5e5f863e67b2c284089827955284b431cd00a6f38db1cc2a4b5d09adc2ee` (1,623 rows, 1,284 confirmed, 0 malformed/conflicting); protected sidecar tree SHA-256 `5db35a13cbd8da905632dc5e55909f56a6f382ab6d3833e763dabcc9c1da6c64` (unchanged after all applies); baseline table counts match sections 2/5 (including 16,668 documents, 11,653 extractions, 1,148,304 fields, 18,060 jobs, 116 `identifier_bboxes`, 4,841 `medicare_patient_sources`, 0 `portraits`/`medicare_afterpay_use`).

## 8. Apply Procedure (After Approval)

1. Enter approved maintenance window; confirm health/jobs idle; stop API/worker writers as appropriate.
2. Create SQLite backup and verify; freeze selection manifest and evidence hashes; run pre-flight gates; abort on any failure.
3. **Stage 1 first:** quarantine originals by moving each selected `original_path` to `<quarantine>/originals/<doc_id><ext>` (same-filesystem atomic rename); move each selected `<thumb_dir>/<doc_id>.*` to `<quarantine>/thumbs/`; append journal + fsync; verify post-move size and SHA-256. No source file is deleted.
4. In one SQLite transaction with `PRAGMA foreign_keys=ON`:
   - Delete audit rows for selected fields from `critical_field_audit`, `identifier_garbage_audit`, `broker_purge_audit` by `field_id` join (exact expected counts).
   - Delete `corpus_reconciliation` rows for selected `document_id`s.
   - Delete `identifier_bboxes` rows for selected docs (expect 0; abort if non-zero).
   - Delete `jobs` for selected docs.
   - Delete `fields` for all extractions of selected docs, then delete extractions for selected docs.
   - Delete selected `documents` rows.
   - Commit only after exact row-count assertions; roll back on any mismatch.
5. Checkpoint WAL; run post-apply verification; restart service in maintenance window and verify `/api/health` and Identities API queue total.
6. Keep quarantine intact; schedule retention review. Do **not** combine Stage 1 and Stage 2 apply in one transaction; each stage gets its own dry-run, approval, manifest, backup, and verification cycle.

## 9. Rollback and Restore

- **Before any purge, reversal is fully possible:** restore SQLite backup and reverse every move in the quarantine manifest (verify destination hashes); thumbnails and originals return; sidecar assets were never touched.
- Because files move before DB transaction, a DB failure leaves files quarantined and DB unchanged; restore from manifest or roll back transaction.
- Manifest and backup contain sensitive information: store with restricted permissions, gitignored, never commit, and never print individual rows.
- Permanent purge requires a second explicit operator approval after retention; until then quarantine is the system of record for deleted originals.

## 10. Post-Apply Verification Gates

Stage 1 expected result (from current baseline):

- Queue API total drops **16,393 → 15,121**; DB documents **16,668 → 15,396**; assigned docs unchanged at **275**.
- Extractions **11,653 → 11,569**; fields **1,148,304 → 1,139,981**; jobs **18,060 → 16,716**.
- Queue status: extracted **11,087 → 11,003**; failed **5,306 → 4,118**.
- `critical_field_audit` 28,395 → 28,164; `identifier_garbage_audit` 18,951 → 18,797; `broker_purge_audit` 383,860 → 381,004; orphan audit rows remain 42.
- `identifier_bboxes` remains 116; `medicare_patient_sources` remains 4,841; `medicare_afterpay_use` remains 0; `portraits` remains 0; `corpus_reconciliation` remains 1,385.
- Quarantine contains exactly 1,272 originals and 1,272 thumbnails with matching manifest bytes/hashes; 0 selected originals remain in source roots.
- `PRAGMA integrity_check=ok`; `foreign_key_check` still 4 baseline rows; no new orphans or broken latest-extraction pointers.
- Sidecar metadata/assets checksum manifest unchanged; 0 sidecar-protected docs touched; `GET /api/health` status ok and `build_commit` unchanged.
- For Stage 2A add expected delta: docs −1,053, originals −770,359,919 B, extractions −1,053, fields −104,532, jobs −1,077, audit −2,439/−1,626/−35,802, thumbs −837, recon 0; queue → 14,068; documents → 14,343.

## 13. Final Post-Apply Verification (2026-12-22)

All checks below were run read-only after restarting `ocrdocs-server.service` and `ocrdocs-worker.service`:

| Check | Final verified value |
|---|---:|
| `/api/health` | `status=ok`, build `adac2b8`, jobs queued 0 / processing 0 |
| Unassigned Queue API total | **13,435** (from 16,393; 2,958 removed, 0 added) |
| DB documents / assigned docs | **13,710 / 275** (assigned unchanged) |
| DB status split | extracted 9,592 / failed 4,118 |
| Queue status split | extracted 9,317 / failed 4,118 |
| Extractions / fields / jobs | **9,853 / 972,099 / 14,966** |
| `corpus_reconciliation` | **1,200** (185 removed) |
| Audit tables (critical / garbage / broker) | **24,728 / 16,508 / 324,552**; 42 orphan rows preserved |
| `identifier_bboxes` / `portraits` | **116 / 0** (unchanged) |
| Medicare tables | patients 3,532; sources 4,841; afterpay use 0; index meta 1 (unchanged) |
| Remaining originals missing / broken latest pointers | **0 / 0** |
| Pre-existing orphan extractions / jobs / fields | **2 / 2 / 0** (unchanged) |
| `PRAGMA integrity_check` / `foreign_key_check` | **ok / 4 baseline rows** |
| Remaining thumbnails | **5,139** (7,607 − 2,468 quarantined) |
| Protected sidecar tree | SHA-256 `5db35a13…` unchanged; 71 protected queue docs intact; removed∩protected 0 |
| Quarantine | **5,426 files / 2,394,401,159 bytes** across 3 stage folders; all targets verified, all source paths absent |
| Backups | 3 files (`integrity=ok`), docs 16,668 / 15,396 / 14,343, retained in `data/backups/` |

Any unexpected drift outside these exact totals was treated as a stop-and-escalate condition; none occurred.

## 11. Deferred Follow-Ups (No Deletion Authority)

1. Re-run second-look VLM on the 2,357 first-pass non-failing photo/blank/other images; separate approval if any become confirmed irrelevant.
2. Survey/review the 1,756 (2026-10-05) and 250 (2026-12-20) uploads that have no survey/VLM coverage, including 256 not-surveyed failed images.
3. Evaluate repair (`scripts/repair_failed_docs.py` pattern) for the 289 decode-error images (1,246,721,406 B) before considering deletion.
4. Review the 71 sidecar-protected queue docs manually; no shared asset deletion.
5. Separate scope decision for extracted PDFs (2,264 / 1,937,266,102 B) and extracted non-image docs (7,017 / 1,142,989,490 B), plus the 17 failed DOCX (10,270,330 B).
6. Update `docs/FAILED_DOC_TRIAGE.md` and `docs/IMAGE_DUPLICATES_REVIEW.md` only if operator wants current live counts; their historical numbers are stale and were not used as current evidence.

## 12. Execution Record and Remaining Deferred Work

Stages 1, 2A, and 2B were executed on 2026-12-22 back-to-back; all stage post-apply gates passed, services were restarted after each stage, `/api/health` is `ok` on build `adac2b820c7cb57ab8f897c755d7d5388414d32d`, and the final Unassigned Queue total is **13,435**. At completion of those stages no permanent purge had been done; the three SQLite backups and all quarantine folders remained in place. The quarantined media was permanently purged later that day under separate explicit operator approval (§14).

Deferred work still held outside the completed stages (no deletion authority): the 4,070 non-confirmed failed images, the 71 sidecar-protected queue docs, 12 confirmed-irrelevant PDFs, extracted PDFs/non-image docs, 17 failed DOCX, second-look VLM reclassification of first-pass photo/blank labels, survey of recent uploads, and repair evaluation for 289 decode-error images. A future permanent-purge decision requires separate explicit operator approval after quarantine retention.

## 14. Permanent Quarantine Media Purge (2026-12-22)

After explicit operator approval to delete all photos and documents found to be useless from the GX10 quarantine folder, all media under `/home/flak3dd/ocrdocs/quarantine/queue-image-cleanup-stage{1,2a,2b}/{originals,thumbs}` was permanently unlinked:

| Stage | Files deleted | Bytes deleted |
|---|---:|---:|
| Stage 1 | 2,544 (1,272 originals + 1,272 thumbs) | 1,158,781,410 |
| Stage 2A | 1,890 (1,053 originals + 837 thumbs) | 773,784,577 |
| Stage 2B | 992 (633 originals + 359 thumbs) | 461,835,172 |
| **Total** | **5,426** | **2,394,401,159** |

- Retained: three restricted `moves.jsonl` manifests (`stage1` 995,579 B; `stage2a` 742,126 B; `stage2b` 390,358 B), the empty quarantine subdirectories, and the three pre-apply SQLite backups in `data/backups/`.
- Pre-delete verification: manifest line counts equaled media file counts for every stage (2,544 / 1,890 / 992); no symlinks or unexpected entries existed; all paths were under the three allowed quarantine stage folders.
- Post-delete verification: **0** media files remain; quarantine size is **2.5 MB** (manifests only); `/api/health` remains `ok/ok` with warnings `[]`, documents 13,710, missing originals 0, Medicare patients/sourceRows 3,532/3,532.
- Because the quarantined media is permanently unlinked, file-level rollback of the 2,958 removed documents is no longer possible; DB backups and move manifests remain as the audit record.
