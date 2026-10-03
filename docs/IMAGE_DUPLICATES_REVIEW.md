# Image duplicate review (2026-10-03)

Corpus-wide duplicate audit of every stored document on the live GX10
(/home/flak3dd/ocrdocs), run as a read-only root script: SHA-256 over all
14,683 original files plus an 8x8 dHash (PIL 10.2.0) over every
image/* document. Zero hash errors; full report at
`data/duplicate_images_report.json` (gitignored, local copy) and
`/tmp/duplicate_images_report.json` on the GX10 until reboot.

## Findings

1. **Exact duplicates: 0 groups.** The upload content-hash dedup
   (`getByContentHash`) is airtight: not one byte-identical pair exists in
   the corpus.
2. **Perceptual duplicates: 357 groups covering 925 documents.** Same
   8x8 luminance gradient, different bytes - the same photo re-encoded,
   re-saved or format-converted. Largest group: 45 documents. By status:
   775 failed, 150 extracted. By MIME: png 507, jpg 381, webp 34, bmp 3.
3. **Truncated-upload signature: 38 documents are exactly 65,536 bytes**, all
   failed JPEGs - a 64 KiB write-boundary artifact from the bulk upload
   window, consistent with the dominant failure cause (no readable image
   content on pass 1).
4. **415 stored content_hash mismatches are explained, not corruption:**
   the EXIF-orientation bake (baked sideways source pixels so OCR sees
   upright pages) rewrites originals in place. Sampled mismatch documents
   were uploaded 2026-09-19 and have file mtimes of 2026-10-03 05:52 UTC,
   i.e. the stored hash predates the rewrite by design.

## Implications

- 775 of the 5,062 failed documents have a perceptual twin already in the
  corpus (150 of those twins are themselves extracted). Reprocessing those
  failed documents cannot add information their twin does not already
  carry; they are better resolved by linking to the twin than by re-OCR.
- The 38 truncated JPEGs are candidates for a fresh upload once the source
  of the truncation is confirmed; no engine change will recover them.
- The dHash index in the local report can seed a "same image" review filter
  in the UI if the operator wants to consolidate duplicate photos.

