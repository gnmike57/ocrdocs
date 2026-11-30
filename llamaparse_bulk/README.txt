LlamaParse bulk analysis - Australia, Europe & USA Greenlighted (Africa Banned)
=============================================================================
What it does: sends each document to LlamaCloud once and runs (a) Classify with the custom Australian-document rules and
(b) Extract with the 100-field schema generated from the regex catalogue (applicant vs other people, parents paired in
order). Results go to a JSONL file you choose. Every cloud job uses disable_cache and is deleted after its result is read.

Gateway rules:
- Australia (Sydney), Europe (eu), and USA / North America (us / usa / na) are greenlighted as fine.
- Africa gateway is strictly banned.

1. Configure your environment (PowerShell):
     $env:LLAMA_CLOUD_API_KEY = "<your LlamaCloud API key>"
     # Optional: if using Australia (Sydney) or custom enterprise endpoint:
     $env:OCRDOCS_LLAMAPARSE_BASE_URL = "https://<your endpoint>"

2. Prove it works on an INVENTED page (no real documents):
     # Europe:
     python llamaparse_bulk.py --check --region eu --endpoint-host api.cloud.eu.llamaindex.ai
     # USA:
     python llamaparse_bulk.py --check --region us --endpoint-host api.cloud.llamaindex.ai
     # Australia (requires OCRDOCS_LLAMAPARSE_BASE_URL):
     python llamaparse_bulk.py --check --region au --endpoint-host <host of your Australian endpoint>

3. Dry run on your file list (sends nothing, shows counts):
     python llamaparse_bulk.py --list files.txt --out results.jsonl --region eu
   files.txt = one document path per line (or use --folder <dir>).

4. Full run, every page of every document, page order, no budget caps:
     python count_pages.py --list files.txt --out-list files_by_pages.txt
   This sorts your list smallest-first ("in order of pages"); each pending file's page count is in --out-counts.

     python llamaparse_bulk.py --list files_by_pages.txt --out results.jsonl --run --region eu --endpoint-host api.cloud.eu.llamaindex.ai --tier agentic_plus --max-files 0 --workers 8
   --tier agentic_plus parses every page of every document with the premium tier; --max-files 0 sends ALL pending
   files in one run (no file cap, no budget cap); --workers 8 is the maximum. Re-running resumes (ok rows skipped,
   failures retried). --redo re-extracts files already marked ok (e.g. to redo the first batch under agentic_plus).
   Raise the job timeout if big documents time out:  $env:OCRDOCS_LLAMAPARSE_TIMEOUT_SECONDS = "1800"

5. Verify every extracted value with the full regex verifier (valueSanity + APRA checks):
     python verify_fields.py --in results.jsonl --out results_verified.jsonl
   Every field gets ok / cjk / junk (+ reason). Review the junk and CJK buckets, then optionally re-run with
   --drop-rejected to drop only the junk fields from the copy.

6. Fire-and-forget the WHOLE run (agentic_plus, page order, no caps, survives PC shutdowns):
     powershell -NoProfile -ExecutionPolicy Bypass -File resume_llamacloud.ps1 -Key "<your key>" -Region eu -EndpointHost api.cloud.eu.llamaindex.ai -RegisterStartup
   Passes the key once (persisted in your user environment), loops until every file is done, and -RegisterStartup
   adds a "on logon" scheduled task so after any reboot just logging in resumes the run. Re-run the same command
   anytime to resume; results\resume.log has the running history. Remove the startup task with -UnregisterStartup.

Notes
- results.jsonl contains extracted personal data. Keep it private.
- Needs Python 3.10+ and Pillow (pip install pillow). No other packages.
- Costs credits per file (an agentic extract of one invented page used 5). Check your contract before large runs.
- Gateways in Africa are banned and will immediately stop execution.
