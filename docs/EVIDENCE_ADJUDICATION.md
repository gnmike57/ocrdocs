# Unassigned image evidence adjudication

**Status:** in progress (measured 2026-12-21)
**Scope:** the `Uncertain Image Evidence` queue served by `/api/unassigned/evidence`:
unassigned headshot crops, unassigned rear-licence occurrences, and the
detector-unverified (`needs_review`) entries.
**Privacy:** this document reports aggregates only. Raw vision results, crop
files, names, DOBs, addresses and document numbers remain in the private
runtime data / local scratch and are never committed.

## What the queue held

| Kind | Unassigned | Needs review | Total queue |
|---|---:|---:|---:|
| Headshot crops | 158 | 15 | 173 |
| Rear-licence occurrences | 9 | 2 | 11 |
| **Total** | **167** | **17** | **184** |

The queue was not "missing faces": many of the 158 unassigned crops were
classic Haar-cascade false positives on ordinary pages (table cells/numbers in
an accounting schedule, maps in a water statement, logos and diagram text)
plus real faces on multi-person documents (e.g. marriage certificates) whose
source page extraction could not be grouped.

## Per-image DeepSeek pass

Every unassigned crop was analysed **individually** through the local
DeepSeek v4.1 Flash route (`http://127.0.0.1:9000`, model returned
`deepseek-ai/deepseek-v4.1-flash-1214`) with:

1. the crop image itself, and
2. the source page rendered at the same scale the headshot extractor used,
   with the crop's bbox highlighted in red (for headshots) or the source
   page/document image (for rear occurrences).

The vision prompt asked for a strict JSON result: `is_face`, `crop_kind`,
`face_count_in_crop`, the highlighted person's name/DOB and page document type
(for headshots), or licence/document type, side, licence/card number, name,
DOB, expiry, address (for rears). Non-DeepSeek fallback responses were
rejected and retried; only results with a DeepSeek model id were accepted.

Then deterministic local matching ran against the live profiles
(`/api/identities`): exact/normalised name (token/compact) plus canonical DOB
(with day/month ambiguity handled), unique-name only when no DOB was visible,
and licence/card/address/DOB for rear crops. Nothing was assigned from visual
similarity alone.

## Decisions and safe apply

`scripts/apply_evidence_adjudication.py` applies a plan with:

- dry-run by default; `--apply` backs up the headshot index, face index,
  rear-licence index and every deleted file under
  `data/backups/evidence-adjudication-<UTC>/` first;
- headshots: per-face `identityId` assignment (the service now reads a
  face-level override without touching legacy record-level rows), a `verify`
  action for detector-unverified crops on an already attached profile, or
  deletion of the face entry + crop file; empty rows are dropped;
- rears: stored `identityId` assignment (`stored_identity` placement), or
  occurrence removal with content-hash assets unlinked only when no remaining
  occurrence references them;
- an aggregate-only audit line appended to
  `data/evidence_adjudication_log.jsonl`.

```bash
python scripts/apply_evidence_adjudication.py \
  --data-root /home/flak3dd/ocrdocs/data \
  --plan /tmp/evidence_plan.json            # dry-run
python scripts/apply_evidence_adjudication.py \
  --data-root /home/flak3dd/ocrdocs/data \
  --plan /tmp/evidence_plan.json --apply    # backup + write
```

`tests/python/test_apply_evidence_adjudication.py` covers dry-run immutability,
assign/delete/verify, backup creation, shared rear-asset retention and
protected already-verified rows.

## Results

### Unassigned queue (167 images) — complete

**Headshot crops (158):**

- DeepSeek per-image classification: **17 real faces** (16 `single_face`, 1
  `two_faces` on a broker flyer), **141 non-faces** (49 map/plan regions, 34
  other/table fragments, 31 scenery, 21 document text, 5 logo/stamp, 1
  table/numbers).
- **9 real faces assigned** to exactly 3 existing profiles by exact
  normalised name + canonical DOB (`tokens_exact`, 9/9) — these were faces on
  multi-person/identity documents whose source page lacked grouped name+DOB.
- **149 deleted** from the headshot index and crop store: 141 non-faces and 8
  decorative stock/marketing photos (7 single faces on flyers + 1 two-face
  flyer crop whose page had no person identity details).
- **0 left for review.**

**Rear-licence occurrences (9):**

- DeepSeek per-card analysis found 5 non-licence / duplicate items deleted:
  2 barcode snippets, 1 noise image, 1 Medicare card (misclassified by the
  old sidecar), and 1 byte-identical duplicate occurrence of the QLD rear card
  (same doc/page hash).
- **4 genuine driver-licence back cards left for review** (2 QLD, 1 VIC, 1 NSW):
  DeepSeek read their visible fields (licence/card number, address, DOB/expiry
  where present) and none matched any existing profile by licence, card,
  address, DOB or name. Deleting genuine evidence without a target profile
  would be destructive, so these 4 stay in the queue for the operator.

### Needs-review queue (17 images) — complete

All 17 detector-unverified items were analysed individually with the same
DeepSeek vision route:

- **15 headshot crops** (from 13 unique crop paths; one crop was duplicated in
  the index) were all non-face crops — table/document text, maps, scenery,
  logos/stamps, a Chinese handwritten signature line on a citizenship
  certificate, etc. All were **deleted** (15 face entries removed; duplicate
  rows cleaned).
- **2 `rear_licence` occurrences** were both **Medicare cards** (not driver
  licences): DeepSeek classified `medicare_card` with 0.98–0.99 confidence.
  Both were **deleted** from the rear-licence sidecar.
- One of the 9 faces assigned from the unassigned queue carried an old
  `verified: false` flag; it was promoted to `verified: true` and now appears
  on its profile gallery.
- **0 left in needs-review.**

## Final live queue (after three safe apply passes + server restart)

| State | Headshot | Rear licence | Total |
|---|---:|---:|---:|
| Assigned | 85 | 61 | **146** |
| Unassigned | 0 | 4 | **4** |
| Needs review | 0 | 0 | **0** |
| **Total** | **85** | **65** | **150** |

Before: 249 headshot crops (76 assigned + 158 unassigned + 15 needs-review) and
72 rear occurrences (61 assigned + 9 unassigned + 2 needs-review), total 321
evidence items. After: **150** — unassigned dropped **167 → 4** and needs-review
**17 → 0**. The 4 remaining unassigned items are the genuine rear driver-licence
cards (2 QLD, 1 VIC, 1 NSW) whose visible fields match no existing profile;
they stay in the UI's `Uncertain Image Evidence // 4` queue for the operator.

- Profiles: **136** unchanged (no fake profiles created).
- Profile photo totals: **69 → 78** (+9 assigned headshot crops now on their
  profiles).
- DeepSeek calls accepted only with model `deepseek-ai/deepseek-v4.1-flash-1214`;
  every one of the 158 unassigned + 17 needs-review images has an individual
  result. Non-DeepSeek fallback responses were rejected and retried.
- UI check via Playwright against `ocr.local`: `Uncertain Image Evidence // 4`,
  4 evidence cards, **0 page errors**; screenshot kept in local scratch only.
- Backups: `data/backups/evidence-adjudication-20261221T053742Z`,
  `.../evidence-adjudication-20261221T054052Z`,
  `.../evidence-adjudication-20261221T054355Z`; summary lines in
  `data/evidence_adjudication_log.jsonl`; DB/original/asset integrity checks ok
  (documents 16,761 unchanged — only evidence index/crop files changed; the
  synthetic upload fixtures used during verification were removed).
