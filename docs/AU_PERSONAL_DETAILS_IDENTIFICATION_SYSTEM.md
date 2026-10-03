---
title: Australian Personal-Details Identification System
code: AU-PII-ID
project: ocrdocs
kind: ai-context-reference
version: 1
last_verified: 2026-09-30
scope: regex dictionaries, extraction engine, statutory validators, key-identifier verification, identity grouping
source_of_truth_ts: src/data/bankFields.ts + src/data/fields/*.ts
engine_ts: src/utils/ocrMatcherEngine.ts
validators_ts: src/utils/australianValidationUtility.ts
worker_py: scripts/ocr_spark_engine.py
catalogue_counts:
  application_fields: 91        # numbers 1-91
  structural_identifiers: 9     # numbers 101-109
  total_definitions: 100
  identity_category_fields: 23
  labelregex_fields: 9
verified_by:
  - tests/bankFields.test.mjs
  - tests/auCollisions.test.mjs
  - tests/ocrEngine.test.mjs
  - tests/parity/au_spec_parity.test.mjs
last_test_run: "19/19 pass - node --test tests/bankFields.test.mjs tests/auCollisions.test.mjs"
---

# Australian Personal-Details Identification System

Single reference for how this repository finds, validates, verifies and groups **Australian personal
details** (names, DOB, addresses, phones, and statutory identifiers: TFN, Medicare, ABN, ACN, BSB,
licence, passport). Written to be consumed by an AI agent: every claim is anchored to `file:line`,
counts are measured, and the invariants section states what must not be broken.

## 0. How to use this document (AI agents)

1. **TypeScript is normative.** `src/utils/ocrMatcherEngine.ts :: extractBankFieldsFromText()` is the
   only producer of persisted fields. The Python dictionary (`BANK_FIELD_PATTERNS`) drives only the
   OCR pass loop and early-stop heuristic. Never re-implement persistence from Python guesses.
2. **Never invent a field id.** Valid ids are exactly the 100 entries in the catalogue
   (`BANK_FIELD_DEFINITIONS` + `CORE_IDENTIFIER_DEFINITIONS`). `identityService.displayNameFor()`
   throws on an unknown id, so a typo becomes a startup/read failure, not silent drift.
3. **Regexes are data, not prose.** To change matching, edit the definition object; to change
   validation, edit `australianValidationUtility.ts`. Do not fork either into a new module.
4. **Section 10 (Invariants) is non-negotiable.** The test suite enforces most of it mechanically.
5. **Checksums beat shapes.** A 6-digit run is not a BSB; a 9-digit run is not a TFN. Only a
   format match *plus* the statutory rule (or label anchor + collision guard) counts.

## 1. System map

| # | Layer | Files | What it does |
|---|-------|-------|--------------|
| 1 | **Regex dictionary (persisted fields)** | `src/data/bankFields.ts` + `src/data/fields/*.ts` | 100 field definitions, each with a typo-tolerant regex (`maxToleranceRegex`, optional `labelRegex`) |
| 2 | **Regex engine (executes it)** | `src/utils/ocrMatcherEngine.ts` | `extractBankFieldsFromText()`: section-aware, proximity-weighted, collision-guarded matching |
| 3 | **AU validation & checksums** | `src/utils/australianValidationUtility.ts` | DOB, postcode, ABN Mod-89, TFN Mod-11, ACN Mod-10, Medicare Mod-10, Luhn, BSB/APRA, phone |
| 4 | **Key identifiers (passport/licence)** | `server/services/identifierKey.ts` + `scripts/verify_identifiers.py` | Format checks + cross-source "triple-check" tiers |
| 5 | **Identity grouping** | `server/services/identityService.ts`, `dobKey.ts`, `identityConsolidation.ts` | Groups documents into people by `sha256(family\|given\|dob)[:16]` |
| 6 | **Worker-side dictionary (Python)** | `scripts/ocr_spark_engine.py`, `scripts/ocr_gates.py` | 60-pattern label dictionary, engine-side validators, S1/S2 gates |
| 7 | **Anti-fabrication guard** | `src/utils/valueSanity.ts` | Rejects form-label / instruction text before storage |

## 2. Fast facts (measured, 2026-09-30)

- Catalogue load: `91 application fields + 9 structural identifiers = 100` definitions.
  - All 100 have `maxToleranceRegex`; exactly `9` have `labelRegex` (the structural identifiers).
  - `23` definitions carry `category: 'identity'`.
- Structural identifiers occupy numbers `101-109`; application fields `1-91`; the numbering is
  contiguous and unique and is asserted by `tests/bankFields.test.mjs`.
- `extractBankFieldsFromText()` returns exactly one `ExtractionResult` per definition
  (contract: 100 results; asserted in `tests/ocrEngine.test.mjs`).
- Validation never deletes a value: a failed statutory rule reduces confidence by 25 and records
  `validationMessage`; it stays visible for human review.
- `--test` proof: `19` tests, `19` pass, `0` fail (bankFields + auCollisions).

## 3. Layer 1 — Regex dictionary (persisted fields)

### 3.1 Definition schema (`src/types.ts:38-51`)

```ts
export interface BankFieldDefinition {
  id: string;                    // stable short id, e.g. "tfn"
  number: number;                // catalogue position; identity grouping sorts by this
  name: string;                  // display name -> the `fields` DB column stores THIS, not `id`
  label: string;
  category: FieldCategory;       // identity | residential | contact | employment | income | expenses | facility
  maxToleranceRegex: string;     // label pattern, OR the VALUE pattern when labelRegex is set
  labelRegex?: string;           // when set: maxToleranceRegex is the value pattern that must follow it
  description: string;
  targetDataType: 'text' | 'date' | 'currency' | 'number' | 'email' | 'phone' | 'identifier';
  exampleLabels: string[];
  sampleExtractedValue: string;  // must self-match for structural identifiers (test-enforced)
}
```

### 3.2 Catalogue layout

| File | Contents |
|------|----------|
| `src/data/bankFields.ts` | `BANK_FIELD_DEFINITIONS` (1-91) + `CORE_IDENTIFIER_DEFINITIONS` (101-109) |
| `src/data/fields/index.ts` | Aggregator: `EXTENDED_BANK_FIELD_DEFINITIONS`, `EXTENDED_CORE_IDENTIFIER_DEFINITIONS` |
| `src/data/fields/identityExtendedFields.ts` | 31-40 + credit score 91 |
| `src/data/fields/residentialExtendedFields.ts` | Extended residential |
| `src/data/fields/contactExtendedFields.ts` | Extended contact |
| `src/data/fields/employmentExtendedFields.ts` | Extended employment |
| `src/data/fields/incomeExtendedFields.ts` | Income fields |
| `src/data/fields/expenseExtendedFields.ts` | Expense fields |
| `src/data/fields/assetLiabilityExtendedFields.ts` | Assets / liabilities |
| `src/data/fields/facilityExtendedFields.ts` | Facility / loan request |
| `src/data/fields/structuralIdentifierFields.ts` | The 9 labelled identifiers: account_number, acn, tfn, medicare_number, bpay_biller_code, card_number_masked (plus abn/bsb/postcode in bankFields.ts) |

Regex conventions (deliberate OCR-noise tolerance):

- Confusable classes: `[l1]` (l/1/I), `[o0]` (o/0), `[s5]` (s/5), `[cs]` (c/s), `[a-z]{3,9}` month names.
- Joiners: `[_-]?`, `[\s_-]?`, `\s*` for hyphen/underscore/space variants.
- Runtime widening: `spaceTolerantLabel()` (engine line 140) rewrites `[_-]` -> `[\s_-]` before compiling, so "First Name" matches. Documented gotcha: `[_-]?` alone does NOT match a space.
- Banned by test: `^` and `$` anchors in `maxToleranceRegex`; every application pattern must have >= 6 alternatives.

### 3.3 Identity-category fields, ids 1-16 and 31-40, 91 (measured 2026-09-30)

```
# number | id | display name | runtime maxToleranceRegex
1  | title_salutation | Title / Salutation       | (tit[l1]e|sa[l1]utation|honorific|prefix|salution|mr|mrs|ms|miss|dr|prof|rev|lord|lady|sir|master|m\.?r\.?|m\.?s\.?|m\.?r\.?s\.?)
2  | given_names      | Given Names / First Name | (given[_-]?names?|first[_-]?name|forename|christian[_-]?name|primary[_-]?name|givenname|firstname|forenames|1st[_-]?name)
3  | middle_name      | Middle Name / Initials   | (middle[_-]?names?|middle[_-]?initials?|other[_-]?names?|second[_-]?name|initials|middlename|mid[_-]?name)
4  | family_name      | Family Name / Surname    | (family[_-]?names?|surname|last[_-]?name|maiden[_-]?name|second[_-]?surname|familyname|lastname|sur[_-]?name|family[_-]?nm)
5  | date_of_birth    | Date of Birth (DOB)      | (dob|d\.?o\.?b|date[_-]?of[_-]?birth|birth[_-]?date|birthdate|born[_-]?on|day[_-]?month[_-]?year|birth[_-]?yr|dobdate|b[_-]?day)
6  | residency_status | Residency / Citizenship  | (residency[_-]?status|citizenship|nationality|permanent[_-]?resident|visa[_-]?holder|citizen|residentstatus|pr[_-]?status|citizen[_-]?status)
7  | marital_status   | Marital / Relationship   | (marital[_-]?status|relationship[_-]?status|single|married|de[_-]?facto|defacto|divorced|spouse|maritalstatus|relationship)
8  | dependants_count | Dependants / Children    | (dependants?|dependents?|children|kids|dependant[_-]?count|family[_-]?members|dependentscount|child[_-]?count|deps)
15 | drivers_licence  | Driver's Licence Details | (driver[_-]?licence|drivers[_-]?license|license|licence[_-]?(?:number|no)|dl[_-]?number|driverslicence|licenceno|drv[_-]?lic|licence[_-]?(?:nsw|vic|qld|wa|sa|tas|act|nt))
16 | passport_details | Passport / Travel Doc    | (passport[_-]?(?:number|no)|passport|travel[_-]?document|document[_-]?number|passport[_-]?expiry|passportno|passpt|travel[_-]?doc)
```

### 3.4 Extended identity fields (31-40, 91)

```
31 | preferred_name   | Preferred Name / Known As | (preferred[_-]?names?|kn[o0]wn[_-]?as|a[l1]ias|inf[o0]rma[l1][_-]?name|ca[l1][l1][_-]?me|pref[_-]?name|ch[o0]sen[_-]?name|n[l1]ck[_-]?name|pref[_-]?nm)
32 | previous_name    | Previous / Maiden Name    | (previ[o0]us[_-]?names?|pri[o0]r[_-]?name|f[o0]rmer[_-]?name|maiden[_-]?names?|birth[_-]?name|prev[_-]?name|name[_-]?at[_-]?birth|changed[_-]?name|f[o0]rmer[_-]?nm)
33 | gender           | Gender / Sex              | (gender[_-]?identity|bi[o0][l1][o0]gica[l1][_-]?sex|gender[_-]?desc|pers[o0]n[_-]?gender|ma[l1]e|fema[l1]e|n[o0]n[_-]?binary|indeterminate|gender)
34 | country_of_birth | Country of Birth          | (c[o0]untry[_-]?of[_-]?birth|birth[_-]?c[o0]untry|p[l1]ace[_-]?of[_-]?birth|birthp[l1]ace|c[o0]b|b[o0]rn[_-]?c[o0]untry|nativity[_-]?c[o0]untry|[o0]rigin[_-]?c[o0]untry)
35 | visa_subclass    | Visa Subclass / Type      | (vi[s5]a[_-]?subc[l1]a[s5][s5]|subc[l1]a[s5][s5][_-]?\d{3}|vi[s5]a[_-]?type|vi[s5]a[_-]?categ[o0]ry|immigrati[o0]n[_-]?status|vi[s5]a[_-]?c[l1]a[s5][s5]|permit[_-]?type|vev[o0][_-]?status)
36 | visa_expiry      | Visa Expiry Date          | (vi[s5]a[_-]?expiry|vi[s5]a[_-]?expires|vi[s5]a[_-]?va[l1]id[_-]?t[o0]|permit[_-]?expiry|cease[_-]?date|vi[s5]a[_-]?end[_-]?date|vi[s5]a[_-]?exp|vev[o0][_-]?expiry)
37 | licence_state    | Driver Licence State      | (licen[cs]e[_-]?state|issuing[_-]?state|lic[_-]?state|licen[cs]e[_-]?jurisdicti[o0]n|driver[_-]?state|d[l1][_-]?state|state[_-]?of[_-]?issue|d[l1][_-]?jurisdicti[o0]n)
38 | licence_expiry   | Driver Licence Expiry     | (licen[cs]e[_-]?expiry|d[l1][_-]?expiry|lic[_-]?exp|licen[cs]e[_-]?expires|licen[cs]e[_-]?va[l1]id[_-]?t[o0]|d[l1][_-]?exp[_-]?date|card[_-]?expiry|driver[_-]?expiry)
39 | joint_applicant  | Joint Applicant Indicator | (j[o0]int[_-]?app[l1]icant|sec[o0]nd[_-]?app[l1]icant|app[l1]icant[_-]?2|c[o0][_-]?b[o0]rr[o0]wer|c[o0][_-]?app[l1]icant|j[o0]int[_-]?b[o0]rr[o0]wer|sec[o0]ndary[_-]?app[l1]icant|j[o0]int[_-]?party)
40 | applicant_role   | Applicant Role / Capacity | (app[l1]icant[_-]?r[o0][l1]e|b[o0]rr[o0]wing[_-]?capacity|primary[_-]?app[l1]icant|b[o0]rr[o0]wer[_-]?type|guarant[o0]r|direct[o0]r[_-]?app[l1]icant|trustee[_-]?app[l1]icant|signat[o0]ry[_-]?r[o0][l1]e)
91 | credit_score     | Credit Score              | (credit[_-]?score|equifax[_-]?one[_-]?score|apply[_-]?one[_-]?score|overall[_-]?score|consumer[_-]?score|experian[_-]?score|bureau[_-]?score|credit[_-]?rating|comprehensive[_-]?score|vedascore)
```

### 3.5 Structural identifiers 101-109: label + value + statutory rule

These 9 are the only definitions with `labelRegex`. The engine composes
`label -> optional filler(no./number/#) -> separator -> VALUE` and **requires the label**:
documents with only a bare number must not populate them (pinned by `tests/auCollisions.test.mjs`).

```
#  | id                | labelRegex (runtime)                                                                                  | maxToleranceRegex = VALUE (runtime)                                                            | statutory rule
101| abn               | ((?:abn|australian[\s_-]business[\s_-]number))                                                        | (\b\d{2}[ ]?\d{3}[ ]?\d{3}[ ]?\d{3}\b)                                                         | ATO Mod-89
102| bsb               | ((?:bsb|bank[\s_-]state[\s_-]branch|branch(?:[\s_-]?(?:code|number|no\.?))?))                          | (\b\d{3}[- ]?\d{3}\b)                                                                          | 6 digits + APRA ADI map
103| postcode          | ((?:post(?:al)?[\s_-]?code))                                                                          | (\b(?:0[2-9]|[1-9][0-9])\d{2}\b)                                                               | 0200-9999 + state coherence
104| account_number    | ((?:bank\s+)?acc(?:oun)?t(?:[\s_-]?(?:number|no\.?|num|#))?)                                          | (\b\d{3}[- ]?\d{3}[- ]?\d{3}\b|\b\d{6,10}\b)                                                   | shape only (6-10 digits)
105| acn               | ((?:acn|australian[\s_-]company[\s_-]number))                                                         | (\b\d{3}[ ]?\d{3}[ ]?\d{3}\b)                                                                  | ASIC Mod-10
106| tfn               | ((?:tfn|tax[\s_-]file[\s_-]number))                                                                   | (\b\d{3}[ -]?\d{3}[ -]?\d{2,3}\b)                                                              | ATO Mod-11
107| medicare_number   | (medicare(?:[\s_-]?(?:card|number|no\.?|num))*)                                                       | (\b[2-6]\d{3}[ ]?\d{5}[ ]?\d(?:[- /]?\d)?\b)                                                   | Medicare Mod-10 + IRN!=0
108| bpay_biller_code  | ((?:bpay[\s_-]?)?biller[\s_-]?code|bpay[\s_-]?code)                                                   | (\b\d{4,6}\b)                                                                                  | shape only
109| card_number_masked| ((?:masked[\s_-]card[\s_-]number|card[\s_-]pan|(?:credit|debit)[\s_-]card(?:[\s_-]?(?:number|no\.?))?|card[\s_-]number)) | ((?<!\w)(?:\d{4}[ -]?(?:[\*X]{4}[ -]?){2}\d{4}|(?:[\*X]{4}[ -]?){3}\d{4}|[\*X]{12}\d{4}|\d{16})\b) | Luhn when unmasked
```

Collision guards (all pinned by tests):

- `findClaimedSpans()` reserves spans of checksum-valid ABNs and AU phone numbers, so BSB/postcode
  sweeps cannot re-read `824 753` out of `51 824 753 556` or `345 678` out of `0412 345 678`.
- A lone ABN does **not** populate TFN / ACN / account_number / Medicare (label required).
- An anchored `BSB:` label always beats an unanchored 3-3 digit group (95 vs 55 confidence;
  unanchored is returned as `ambiguous`, invalid as 30).

## 4. Layer 2 — Engine: how the dictionary is executed

Entry point: `extractBankFieldsFromText(text)` -> `src/utils/ocrMatcherEngine.ts:29`.
Imported by `server.ts:27`; runs on native PDF text (`pdf-parse`) and on every worker
`POST /api/jobs/:id/result`, and is the **only** producer of persisted fields
(`rawText` is size-capped before matching per `.junie/skills/ocr-pipeline-upgrade/reference/pipeline-architecture.md`).

Pipeline (line refs = `src/utils/ocrMatcherEngine.ts`):

1. **Catalogue load** (`:30`) — `[...BANK_FIELD_DEFINITIONS, ...CORE_IDENTIFIER_DEFINITIONS]`,
   exactly one `ExtractionResult` per definition (contract: 100 results).
2. **Document context** (`:71` `analyzeDocumentContext`) — splits on `\r?\n`, classifies lines into
   sections: `HEADER`, `PERSONAL_IDENTITY` ("1. PERSONAL", "APPLICANT", "PERSONAL IDENTIFIER"),
   `RESIDENTIAL_CONTACT` ("ADDRESS & ACCOMMODATION", "RESIDENTIAL:"), `EMPLOYMENT_INCOME`
   ("3. EMPLOYMENT", "JOB & INCOME"), `FINANCIAL_POSITION` ("HEMIS LIVING COSTS"), `FACILITY_REQUEST`
   ("5. FACILITY REQUEST", "BALANCE TRANSFER").
3. **Per-field anchor regex** (`extractSingleFieldWithContext`, `:173`):
   - label := `spaceTolerantLabel(field.labelRegex ?? field.maxToleranceRegex)` (`:140`, `:344`)
   - labelled (`labelRegex` set, `:347`):
     `(?:^|[^a-zA-Z0-9_])LABEL(?:\s*(?:no\.?|num(?:ber)?|#)?\s*[:=#\-]?\s*)VALUE` with `gi`
   - plain (`:348`):
     `(?:^|[^a-zA-Z0-9_])LABEL(?:\s*[:=\-]\s*|\s+)([^\n\r]{2,95})` with `gi`
4. **Specialised handlers** before the generic path:
   - **ABN** — Mod-89 first, ATO keyword proximity disambiguation, returns canonical `XX XXX XXX XXX`.
   - **BSB** (`:260`) — collects `\d{3}[- ]\d{3}`, drops overlaps with `findClaimedSpans()` (`:149`),
     prefers a preceding `bsb|branch` token.
   - **Postcode** (`:304`) — only accepts `(?:0[2-9]|[1-9][0-9])\d{2}` when a state token (`NSW…NT`)
     appears within the previous 12 chars, or `postcode` within the previous 20; excludes money/date
     contexts via lookarounds.
5. **Disambiguation** (`disambiguateCandidates`, `:470`) — scores all candidates by document section +
   line proximity + NLP markers; sets `disambiguationStrategy` (`REGEX_EXACT`,
   `KEYWORD_PROXIMITY_HEURISTIC`), `nlpApplied` adds +4 confidence (cap 99).
6. **Value shaping** — `cleanExtractedValue` (`:780`) per `targetDataType`; `calculateConfidence` (`:815`).
7. **Address decomposition** — `parseAustralianAddress` (`:626`) splits unit / street no / street name
   / type / suburb / state / postcode; `verifyPostcodeStateCoherence` (`:728`); incoherent pair
   costs −15 confidence (floor 60).
8. **Field validation** — `validateField` (`:835`) delegates to `validateAustralianField` (validators `:572`).
9. **Post-processing in the entry point**:
   - Step 3 (`:42-60`) — `cleanNameValue` + `rejectReason` (`src/utils/valueSanity.ts`); rejected value
     becomes `status: 'missing'`, `extractedValue: null`, `confidence: 0`.
   - Step 4 (`:63`) — `enforceAustralianFormattingRules` (validators `:733`): statutory fail -> `isValid:false`,
     confidence −25 (floor 45); statutory pass -> +3 (cap 99).

`ExtractionResult` carries: `fieldId`, `fieldName`, `category`, `matchedAnchor`, `extractedValue`,
`confidence`, `matchIndex`, `regexPattern`, `status` (`matched|missing|ambiguous`), `contextSnippet`,
`isValid`, `validationMessage`, `parsedStructure`, `disambiguation`.

Confidence calibration found in code:

| Situation | Confidence |
|-----------|-----------|
| NLP-disambiguated candidate | base + 4 (cap 99) |
| BSB labelled / unanchored / invalid | 95 / 55 (`ambiguous`) / 30 |
| Postcode valid / invalid | 90 / 40 |
| Address state<->postcode incoherent | −15 (floor 60) |
| Enforcement: statutory pass / fail | +3 (cap 99) / −25 (floor 45) |
| Python engine-side standalone BSB / DOB | 0.60 / 0.85 (label-scoped OCR conf wins) |

## 5. Layer 3 — Australian validation & checksum rules

File: `src/utils/australianValidationUtility.ts`. Every rule is format-only and never rewrites a
stored value; it returns `{ isValid, message, canonical?, errorCode? }` plus, via
`validateAustralianField`, a `validationDetails.ruleCode` used for the UI and confidence adjustment.

| Validator | Line | Input contract | Algorithm / bound | Canonical output |
|-----------|------|----------------|-------------------|------------------|
| `repairOcrDigits` | 124 | identifier with letter/digit OCR confusions | repairs only when the repaired value still passes its checksum | repaired string or `null` |
| `validateAustralianDob` | 129 | date of birth | `DD/MM/YYYY` (also tolerates `-`, `.`); real calendar date; not future; age 16-120 (`OCRDOCS_MIN_APPLICANT_AGE`); evaluated in `Australia/Sydney` | `canonicalDate`, `age`, `ambiguousOrder` |
| `validateAustralianPostcode` | 277 | 4 digits | range `0200-9999`; state allocation map; state coherence vs detected address state | `canonicalPostcode`, `allocatedState` |
| `validateAustralianTfn` | 365 | 8 or 9 digits | 9-digit weights `[1,4,3,7,5,8,6,9,10]`; 8-digit legacy `[10,7,8,4,6,3,5,1]`; `sum % 11 == 0` | digits |
| `validateAustralianAcn` | 376 | 9 digits | `check = (10 - (sum(first8, [8,7,6,5,4,3,2,1]) % 10)) % 10`; must equal digit 9 | digits |
| `validateAustralianMedicare` | 387 | 10 digits (+ optional IRN) | first digit `2-6`; `sum(first8, [1,3,7,9,1,3,7,9]) % 10 == digit 9`; IRN (digit 10) != 0 | digits |
| `validateCardLuhn` | 399 | 13-19 digits, masked allowed | masked (`*`/`x`/`X`) is format-only valid; unmasked must pass Luhn | digits |
| `validateAustralianAbn` | 419 | 11 digits | ATO Mod-89: subtract 1 from digit 1, weights `[10,1,3,5,7,9,11,13,15,17,19]`, `sum % 89 == 0` | `XX XXX XXX XXX` |
| `validateAustralianBsb` | 485 | 6 digits (`XXX-XXX`) | rejects `000000`; prefix -> `APRA_ADI_MAP` institution; 3rd digit -> state region | `XXX-XXX` |
| `validateAustralianMobilePhone` | 535 | AU phone | normalises `+61 4xx`; mobile `04\d{8}`; landline `02/03/07/08` | `04xx xxx xxx` or `(0x) xxxx xxxx` |
| `validateAustralianField` | 572 | `(fieldId, value, stateContext?)` | switch: `abn`, `bsb`, `tfn`, `acn`, `medicare_number`, `card_number_masked`, `date_of_birth`, `postcode`, phone, default `AU_GENERAL` | `validationDetails.ruleCode` |
| `enforceAustralianFormattingRules` | 733 | all `ExtractionResult[]` | detects address state (`parsedStructure.state` or `\b(NSW\|VIC\|QLD\|WA\|SA\|TAS\|ACT\|NT)\b`), re-validates every matched value, adjusts confidence | results with `isValid`/`validationMessage`/`canonicalValue` |

Rule codes (`src/types.ts:54`): `AU_DOB_FORMAT`, `AU_POSTCODE_4DIGIT`, `AU_ABN_MOD89`,
`AU_BSB_FORMAT`, `AU_PHONE_FORMAT`, `AU_TFN_MOD11`, `AU_ACN_MOD10`, `AU_MEDICARE_MOD10`,
`AU_CARD_LUHN`, `AU_GENERAL`.

BSB support data (`:55-80`): `APRA_ADI_MAP` (e.g. `06` CBA, `08` NAB, `01` ANZ, `03` Westpac,
`484` Suncorp, `633` Bendigo/Adelaide) and `BSB_STATE_DIGIT_MAP` (`2` NSW/ACT, `3` VIC/TAS, `4` QLD,
`5` SA/NT, `6` WA).

Confidence consequences of validation (in `enforceAustralianFormattingRules`):

- fail -> `isValid: false`, `confidence = max(45, confidence - 25)`
- pass on a statutory rule (ruleCode != `AU_GENERAL`) -> `confidence = min(99, confidence + 3)`
- `canonicalValue` is always propagated for display/export when a rule produces one.

## 6. Layer 4 — Key identifiers: passport & driver's licence

Ownership rule (from the module header): the Australian passport number and driver's-licence number
are the most important key details, so they get a **format check + cross-source corroboration count**
and exact source-file traceability — not just another extracted field.

### 6.1 TypeScript — `server/services/identifierKey.ts`

| Item | Line | Value / rule |
|------|------|--------------|
| `COUNTRY_PREFIXES` | 28 | `AUS, CHN, NZL, GBR, CAN, USA, HKG, SGP, IND, PHL, VNM` (stripped when glued to the number) |
| `PASSPORT_RE` | 30 | `^[A-Z]{1,2}\d{6,8}$` — matches corpus forms `G50429525`, `E9628011`, `PB24868462`, `N6354675` |
| `LICENCE_RE` | 31 | `^(?=.*\d)[A-Z0-9]{7,10}$` — 7-10 alphanumerics, >= 1 digit |
| `LICENCE_LETTER_BUDGET` | 32 | `2` — at most 2 letters, so trailing state code `081793L` passes and a word fails |
| `stripCountry` | 38 | removes a leading `AUS ` / `CHN` style prefix |
| `canonicaliseIdentifier` | 53 | uppercase -> first value before `;` or `/` -> strip country -> remove `[\s\-.]` |
| `isValidIdentifier` | 61 | `passport` -> `PASSPORT_RE`; `licence` -> `LICENCE_RE` + letter budget + must contain a digit |
| `verificationTier` | 78 | no value / format fail -> `format_fail`; `sourceCount >= 2` -> `triple_checked`; else `single_source` |
| `tierExplanation` | 88 | human text shown on the identity page tooltip |

Consumed by `identityService.KeyIdentifier` (`identityService.ts:154-169`): `kind`,
`label`, `value`, `canonical`, `tier`, `explanation`, `sourceCount`, `sources[{documentId, filename}]`.

### 6.2 Python twin — `scripts/verify_identifiers.py`

| Item | Line | Value / rule |
|------|------|--------------|
| `IDENTIFIER_FIELDS` | 58-61 | `passport -> {passport_details}`; `licence -> {drivers_licence_number, drivers_licence}` |
| `COUNTRY_PREFIXES` | 64 | same list as TS (plus `AUS.`, `CHN.` variants) |
| `PASSPORT_RE` | 67 | `^[A-Z]{1,2}\d{6,8}$` |
| `LICENCE_RE` | 69 | `^(?=.*\d)[A-Z0-9]{7,10}$` |
| `LICENCE_LETTER_BUDGET` | 72 | `2` |
| `classify` | 110-114 | format fail -> `format_fail`; `source_count >= 2` -> `triple_checked`; else `single_source` |

The two implementations **must agree** (`identifierKey.ts:15-17`); parity is pinned by
`tests/identifierKey.test.mjs` and `tests/python/test_identifiers.py`. The script reads the verified
JSONL, counts distinct source files per canonical value, writes
`{kind, canonical, raw_example, verif2, source_count, sources[]}`, and never deletes a value — a
format failure is annotated for human review.

## 7. Layer 5 — Identity grouping & consolidation

`server/services/identityService.ts` groups documents into people **at read time** (no `identities`
table), so grouping can never drift from the field rows (`:1-12`).

- Key: `sha256(family|given|dob)[:16]` — `identityIdFor` (`:214`) hashes
  `normalizeText(family) | normalizeText(given) | normalizeDob(dob)`; `normalizeText` (`:194`)
  lowercases and collapses whitespace; `normalizeDob` (`:204`) delegates to `canonicalDob`.
- Rule: a document whose **latest** extraction lacks `family_name` or a reliable DOB is reported
  `unassigned`, never guessed into a bucket (latest = index 0; repo orders `created_at DESC`).
- `displayNameFor` (`:33`) resolves short ids to catalogue display names and throws on unknown ids.
- `FIELD_ORDER` (`:53-56`) sorts each identity's breakdown by catalogue `number` (identity -> 104+).
- `KeyIdentifier` promotion (`:154`) and `CreditScoreSummary` (`:172`) are the promoted fields;
  everything else lives in `fieldBreakdown`.

`server/services/dobKey.ts` — canonical DOB keying:

- `canonicalDob` (`:111`) accepts `24/11/1963`, `1988-06-14`, `24 NOV 1963`, `November 24, 1963`,
  `16JUL2019`, `14/06/88` (2-digit pivot at 30 -> 1900s/2000s, `:64`), `28 JUN 84`.
- Day-first is only *proven* when day > 12; ambiguous numeric values keep raw digits so two different
  people can never merge.
- Measured rationale (`:12-13`): digits-only strip turned `24 NOV 1963` into `241963` != `24/11/1963`
  -> `24111963`, which split one person in two (34 splits; 149 -> 115 identities).
- `isReliableDob` (`:76`) rejects word-only / multi-date junk so it cannot manufacture an identity.

`server/services/identityConsolidation.ts` — fuzzy merge helpers:
`nameTokens` (`:24`), `closeEnough` (`:52`, exact/fuzzy Levenshtein <= 1), `looseDobKey` (`:64`),
`namesCompatible` (`:98`), `consolidateBuckets` (`:139`), `licenceKey` (`:191`), `addressKey` (`:197`).

`server/services/medicareService.ts` — real patient PHI; never logs field values (`:15-16`):

- Imports `data/medicare_index.json` into `medicare_patients` / `medicare_patient_sources`,
  fingerprint-guarded, with `MEDICARE_IMPORT_RULE_VERSION = 2` (`:42`) so a rule change re-imports
  even when the JSON is byte-identical.
- `syncMedicareIndex` (`:189`), `getMedicareSummary` (`:372`), `queryMedicarePatients` (`:524`),
  `allMedicarePatients` (`:565`), `getMedicarePatient` (`:584`); expiry semantics in
  `src/utils/medicareExpiry.ts` (MM/YY window; current month never "expired").

Cross-language lockstep: `scripts/build_headshots_index.py:70-73` states it must copy
`identityService.ts` + `dobKey.ts` helpers exactly, or head photos attach to identityIds the app
never produces. `scripts/critical_field_rules.py` holds conservative DOB/BSB/account format checks
shared by the corpus loaders and the runtime audit (never rewrites a value).

## 8. Layer 6 — Python worker side (engine twin)

`scripts/ocr_spark_engine.py` — deployed on the DGX/gx10 worker; drives OCR passes only.

| Item | Line | Notes |
|------|------|-------|
| `BANK_FIELD_PATTERNS` | 187 | 60 `re.compile(..., re.I)` label patterns; the worker-side twin of the catalogue |
| `validate_australian_abn` | 385 | Mod-89, weights `[10,1,3,5,7,9,11,13,15,17,19]`, digit 1 minus 1 |
| `validate_australian_bsb` | 396 | 6 digits and prefix `1..99` |
| `validate_australian_dob` | 405 | `DD/MM/YYYY` shape + real date + not future + age 16-120, `OCRDOCS_MIN_APPLICANT_AGE` |
| `validate_australian_phone` | 426 | `+61 4xx` / `04xx` / `0[2378]` |
| `validate_australian_postcode` | 431 | `0200-0299`, `0800-0999`, `1000-9999` |
| `extract_australian_banking_fields` | 830 | contextual line-scan: label matched -> value after first `: / - / = / tab`; merge rule "accept only when empty or line confidence is higher" |
| standalone claims | 864-909 | ABN (Mod-89) first, then BSB; spans already owned by a stronger identifier are not re-read |
| `process_document_multipass` | 1285 | 10-pass loop with early-stop and monotonic quality invariant; `field_keys = BANK_FIELD_PATTERNS.keys()` (`:1307`, `:1470`) |

Colon-gating principle (`docs/OCR_FIELD_PATTERNS.md`): the label regex only decides *which line*
belongs to a field; the value is taken after a `:` / `-` / `=` / tab, so a bare label word in prose
yields nothing. The 60 keys were reviewed field-by-field (30 original + 30 added) with these
documented mitigations: DOB label separator widened to `[\s_-]?`; standalone BSB requires a `-`/space
between triads and drops to `0.60` confidence; standalone DOB `0.85`; ABN stays authoritative (Mod-89).

Other worker pieces:

- `scripts/ocr_gates.py` — cheap pre-GPU gates: S1 low-res text probe + orientation, S2 "regex clear"
  using probes for `email`, `au_phone`, `abn`, `bsb`, `date` (`:28-32`), `regex_hits` (`:108`),
  `s2_decision` (`:115`). If S2 is clear the page can skip the GPU read (with an audit sample rate).
- `scripts/llamacloud/extract_schema.json` + `classify_rules.json` — cloud/VLM JSON schema describing
  AU identifiers (ABN with modulo 89, BSB, TFN, Medicare, AU phone examples); generated by
  `scripts/build_extract_schema.mjs` (`EXTRA_APPLICANT_FIELDS` :16-19, system prompt :95).
- `scripts/critical_field_rules.py` — `CRITICAL_FIELDS` (DOB / BSB / account, `:14-18`),
  `_valid_dob` (`:41`), `classify_critical_field` (`:82`); format-only, never rewrites, shared by the
  corpus loaders and the runtime audit.
- Env knobs: `OCRDOCS_ENABLE_HANDWRITING_ENGINE` (:86), `OCRDOCS_HANDWRITING_MODEL` (:87),
  `OCRDOCS_HYBRID_TIMEOUT_SECONDS` (:89), `OCRDOCS_ENGINE_TIMEOUT_SECONDS` (:97),
  `OCRDOCS_NATIVE_TEXT_MIN_CHARS` (:445), `OCRDOCS_NO_TEXT_ALNUM_MIN` (:447); logs to
  `NVME_DIR/logs`, errors to `pipeline_errors.log` (:74-82).

## 9. Layer 7 — Anti-fabrication guard (`src/utils/valueSanity.ts`)

Written after reading all 44 identities the pipeline produced: ~47% of populated values were the
form's own label or instruction text (e.g. `"(in full)"` as a given name, `"or Medicare card."` as a
licence). Those fabricated fake people. This module sits between extraction and storage:

- `LABEL_WORDS` (:13-22) — vocabulary of form labels ("given name", "tfn", "medicare", "postcode", …).
- `INSTRUCTION_MARKERS` (:25-28) / `STOP` (:30) — words addressed to the person filling the form.
- `PURE_LABELS` (:32) — single tokens that are never data ("number", "address", "email", …).
- `Rejection` union (:34-36) — `label-text | instruction-text | question | not-a-name | not-a-date |
  not-an-email | not-a-mobile | not-an-address | not-an-id`.
- `typedFieldRejection` (:45-60) — shape checks: email regex; mobile `^(?:04\d{8}|614\d{8})$` and no
  word; address needs a digit + street word + length >= 8 + no `|`; licence/passport needs a digit,
  <= 2 alpha words, <= 24 chars.
- `stripLabelWords` (:65) — trims label words from both ends (`"or family name Reddy"` -> `"Reddy"`).
- `rejectReason` (:81) — the decision function: empty -> `label-text`; DOB must be date-shaped and
  <= 24 chars; `?` -> `question`; names must clean to <= 4 words with no digits/brackets; typed shape
  failures; >= 80% label words -> `label-text`; instruction markers with >= 4 words, or stop-word
  ratio >= 0.3 with >= 6 words, or a >= 4-word lowercase sentence -> `instruction-text`.
- `cleanNameValue` (:122) — the name-field cleaner used by the engine before `rejectReason`.

Engine integration: `extractBankFieldsFromText` step 3 (`ocrMatcherEngine.ts:42-60`) maps a rejected
value to `status: 'missing'`, `extractedValue: null`, `confidence: 0` and records
`validationMessage: 'Rejected <reason>: "<value>" is form text, not a value.'`

## 10. Verification & tests

Run: `npm test` (all), `npm run test:unit` (catalogue + engine + validators), or focused:

```
node --test --test-timeout=30000 tests/bankFields.test.mjs tests/auCollisions.test.mjs
```

Last verified run (2026-09-30): **19 tests, 19 pass, 0 fail**.

| Suite | What it pins |
|-------|--------------|
| `tests/bankFields.test.mjs` | inventory >= 100 (91 app + 9 structural); numbering contiguous `1..91` and `101..109`, unique ids; category/`targetDataType` in the `src/types.ts` unions; all patterns compile, >= 6 alternatives, no `^`/`$`; structural `sampleExtractedValue` self-matches; no forbidden accuracy claims; no secrets/API keys/Windows user paths; 9 modular files + aggregator; negative self-tests catch in-memory mutations |
| `tests/auCollisions.test.mjs` | ABN digits never re-read as BSB; phone tail never BSB; anchored BSB wins next to ABN/phone; valid ABN beats keyword-adjacent invalid; 16-digit card yields no ABN; years/amounts/DOB are not postcodes but a state-anchored code is; TFN/ACN/Medicare require their own label; lone ABN does not populate TFN/ACN/account/Medicare; checksums accept known-good and reject known-bad; OCR repair only when the repaired ABN passes |
| `tests/ocrEngine.test.mjs` | exactly 100 results; whitespace-only and very long text do not throw; determinism; unique `fieldId`s; canonical value propagation; >= 25% matched on a rich sample |
| `tests/parity/au_spec_parity.test.mjs` | TS engine and Python engine agree on AU spec outputs |
| `tests/identifierKey.test.mjs`, `tests/dobKey.test.mjs`, `tests/identities.test.mjs`, `tests/python/test_identifiers.py` | passport/licence tiers, DOB keying, identity grouping, Python parity |
| `tests/vlmFieldMerge.test.mjs`, `tests/valueSanity.test.mjs` | VLM field merge (TFN warning state), label/instruction rejection |

## 11. Extension recipes

**A. Add a personal-detail field**
1. Choose the module in `src/data/fields/` (identity -> `identityExtendedFields.ts`).
2. Append a definition with the next free `number` in its range (identity range 31-40/91; keep
   numbering contiguous — the test fails otherwise).
3. `maxToleranceRegex` with >= 6 alternatives, OCR confusables (`[l1]`, `[o0]`, `[s5]`), `[_-]?` joiners,
   no `^`/`$`; add `labelRegex` + a value pattern only if this is a labelled identifier.
4. `exampleLabels` and a truthful `sampleExtractedValue` (must self-match for structural identifiers).
5. If it is an identifier, consider a validator; wire it in `validateAustralianField` and add a
   `ruleCode` to the union in `src/types.ts:54`.
6. Add tests (inventory, self-match, positive + negative extraction, collision) and regenerate
   `docs/stage2/field-inventory.json` via `scripts/generate_field_inventory.mjs`.

**B. Change a matching rule** — edit only the definition object; keep the structural constraints above;
remember the engine rewrites `[_-]` -> `[\s_-]` at compile time; re-run bankFields + ocrEngine +
auCollisions + parity.

**C. Add a validator** — implement `validateAustralianX` in `australianValidationUtility.ts`, add the
rule code, wire the switch at `:572`, adjust the confidence in `enforceAustralianFormattingRules`
(statutory pass/fail is automatic once a ruleCode is returned), and test both accept and reject cases
with real published examples.

**D. Add a key-identifier kind** — change `identifierKey.ts` and `scripts/verify_identifiers.py`
together (they must agree), add tests on both sides, expose it through `identityService.KeyIdentifier`.

## 12. Invariants (do not break)

1. `extractBankFieldsFromText` is the only producer of persisted fields; Python field guesses never persist.
2. Every definition compiles, has >= 6 label alternatives, and contains no `^`/`$` anchor.
3. One `ExtractionResult` per definition — the 100-result contract is asserted by tests.
4. Weaker digit sweeps must respect `findClaimedSpans()`; a bare number must never populate a
   labelled identifier (TFN/ACN/Medicare/account).
5. `fields` rows store the catalogue **display name**, not the id; `displayNameFor` throws on unknown ids.
6. DOB keying: never guess an ambiguous day/month order; unparseable dates collapse to raw digits.
7. Grouping: missing `family_name` or a reliable DOB -> document is `unassigned`, never guessed.
8. Validation never deletes: a failed rule lowers confidence and records a message; values stay reviewable.
9. `valueSanity` runs before validation/persistence; form labels and instruction sentences are not data.
10. `identifierKey.ts` and `verify_identifiers.py` stay in lockstep, as do `identityService.ts`/`dobKey.ts`
    and `scripts/build_headshots_index.py`.

## 13. Glossary (Australian identifiers)

| Term | Meaning | Where handled |
|------|---------|---------------|
| **TFN** | Tax File Number, 8-9 digits, ATO mod-11 checksum | definition 106; `validateAustralianTfn` |
| **ABN** | Australian Business Number, 11 digits, ATO mod-89 | definition 101; `validateAustralianAbn` |
| **ACN** | Australian Company Number, 9 digits, ASIC mod-10 | definition 105; `validateAustralianAcn` |
| **Medicare number** | 10 digits starting 2-6 + IRN, mod-10 | definition 107; `validateAustralianMedicare` |
| **IRN** | Individual Reference Number, the 10th Medicare digit; must be non-zero | `validateAustralianMedicare` |
| **BSB** | Bank-State-Branch, 6 digits; institution + state derived from prefix | definition 102; `validateAustralianBsb` + `APRA_ADI_MAP` |
| **BPAY biller code** | 4-6 digit biller identifier | definition 108 (shape only) |
| **Luhn** | mod-10 check used for card numbers | `validateCardLuhn` |
| **G-NAF** | Geoscape address reference; the engine decomposes addresses into its components | `parseAustralianAddress` |
| **APRA ADI** | Authorised Deposit-taking Institution register used to name the BSB issuer | `APRA_ADI_MAP` |
| **ANZSIC** | Australian/New Zealand industry classification (field 63) | catalogue only |
| **PHI** | Protected health information (Medicare index) | `medicareService.ts` |

## 14. File & line index (quick map)

| Concern | Location |
|---------|----------|
| Field definition type | `src/types.ts:38` |
| Catalogue + core identifiers | `src/data/bankFields.ts` (1-91, 101-109) |
| Modular definitions | `src/data/fields/*.ts`, aggregator `src/data/fields/index.ts` |
| Engine entry point | `src/utils/ocrMatcherEngine.ts:29` |
| Section analysis | `:71` |
| Label space-widening | `:140` |
| Claimed spans / collision guard | `:149`, `:164` |
| Per-field matching | `:173`; labelled vs plain regex `:343-349` |
| BSB / postcode specials | `:260`, `:304` |
| Disambiguation | `:470` |
| Address parsing / state coherence | `:626`, `:728` |
| APRA lookup | `:758` |
| Value cleaning / confidence / validateField | `:780`, `:815`, `:835` |
| Validators (DOB/TFN/ACN/Medicare/Luhn/ABN/BSB/phone) | `src/utils/australianValidationUtility.ts:129,365,376,387,399,419,485,535` |
| Field -> rule switch | `:572`; enforcement `:733` |
| Key identifiers (TS / Python) | `server/services/identifierKey.ts`; `scripts/verify_identifiers.py` |
| Identity grouping | `server/services/identityService.ts` (`:214` id, `:227` service) |
| DOB canonicalisation | `server/services/dobKey.ts:111` |
| Consolidation helpers | `server/services/identityConsolidation.ts` |
| Medicare index (PHI) | `server/services/medicareService.ts` |
| Sanity guard | `src/utils/valueSanity.ts` |
| Python dictionary + validators | `scripts/ocr_spark_engine.py:187`, `:385-437`, `:830` |
| Python gates | `scripts/ocr_gates.py` |
| Cloud schema | `scripts/llamacloud/extract_schema.json` |
| Persisted critical-field checks | `scripts/critical_field_rules.py` |
| Pattern review notes | `docs/OCR_FIELD_PATTERNS.md` |
| Generated inventory | `docs/stage2/field-inventory.json` |

---

*Generated 2026-09-30 from the working tree; counts and line references measured against commit
`720cfea` on branch `main`. Companion plain-text extraction edition (rules for reading `.txt`
document text): `AU_PII_ID_TXT_EXTRACTION.txt`.*
