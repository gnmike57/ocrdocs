#!/usr/bin/env python3
"""Cloud OCR rescue bridge for the resilience ladder.

Called by the server (server.ts -> runCloudRescue) only when every local rung
failed: no worker process could be restarted or spawned, and a job has been
queued past the cloud threshold. It parses one file with the existing
LlamaCloud client and posts the result to the server exactly the way a worker
would. The result endpoint is idempotent, so a retry cannot double-write.

Contract
--------
Exit 0    -> the server accepted the result (HTTP < 300).
Exit != 0 -> nothing was written; the server records the failure against the
             cloud rung's circuit breaker and the job eventually becomes a
             visible review item instead of queue sediment.

Security: the bearer token comes from --token or DGX_WORKER_TOKEN and is sent
only to the --server base URL given by the caller. The cloud API key comes from
the environment (LLAMA_CLOUD_API_KEY) and is never printed.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--job", required=True, help="job id to post the result against")
    ap.add_argument("--file", required=True, help="path to the original document")
    ap.add_argument("--server", required=True, help="server base URL")
    ap.add_argument("--token", default="", help="worker bearer token (default DGX_WORKER_TOKEN)")
    ap.add_argument("--timeout", type=float, default=600.0)
    return ap.parse_args(argv)


def build_payload(result) -> dict:
    """Map a CloudResult onto the worker result contract, defensively.

    The field dictionaries come from the cloud extractor and have varied key
    names across schema revisions, so the mapping accepts the plausible
    spellings rather than assuming one. Nothing is invented: entries without a
    usable name AND value are dropped, never defaulted.
    """
    page_texts = [t for t in (getattr(result, "page_texts", None) or []) if t]
    raw_text = "\n".join(page_texts)
    fields = []
    for item in getattr(result, "fields", None) or []:
        if not isinstance(item, dict):
            continue
        name = item.get("name") or item.get("field") or item.get("id") or item.get("field_id")
        value = item.get("value")
        if not isinstance(name, str) or not isinstance(value, str) or not value.strip():
            continue
        entry = {"name": name, "value": value}
        for key in ("confidence", "subject", "section", "evidence"):
            if key in item:
                entry[key] = item[key]
        if "digits_verified" in item:
            entry["digits_verified"] = item["digits_verified"]
        fields.append(entry)
    payload = {
        "status": "SUCCESS",
        "rawText": raw_text,
        "engineUsed": "llamacloud-rescue",
        "passes": [
            {
                "engine": "llamacloud-rescue",
                "pages": len(page_texts),
                "credits": getattr(result, "credits", None),
            }
        ],
    }
    if fields:
        payload["vlmFields"] = fields
    document_type = getattr(result, "document_type", None)
    if isinstance(document_type, str) and document_type:
        payload["documentType"] = document_type
    return payload


def main(argv=None) -> int:
    args = parse_args(argv)
    path = Path(args.file)
    if not path.is_file():
        print(f"cloud rescue: file not found: {path}", file=sys.stderr)
        return 2

    import os

    token = args.token or os.environ.get("DGX_WORKER_TOKEN", "")
    if not token:
        print("cloud rescue: no worker token (--token or DGX_WORKER_TOKEN)", file=sys.stderr)
        return 2

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        import ocr_llamacloud as cloud  # noqa: E402
    except Exception as exc:  # pragma: no cover - import guard
        print(f"cloud rescue: LlamaCloud client unavailable: {exc}", file=sys.stderr)
        return 3

    if not cloud.enabled():
        print("cloud rescue: OCRDOCS_LLAMAPARSE is not 'full'", file=sys.stderr)
        return 3

    try:
        result = cloud.LlamaCloud().analyze(path.read_bytes(), path.name)
    except Exception as exc:
        print(f"cloud rescue: cloud parse failed: {exc}", file=sys.stderr)
        return 4

    payload = build_payload(result)
    if not payload["rawText"].strip():
        print("cloud rescue: cloud returned no text", file=sys.stderr)
        return 5

    import requests  # noqa: E402

    url = f"{args.server.rstrip('/')}/api/jobs/{args.job}/result"
    try:
        resp = requests.post(
            url,
            headers={"Authorization": f"Bearer {token}"},
            json=payload,
            timeout=args.timeout,
        )
    except Exception as exc:
        print(f"cloud rescue: posting result failed: {exc}", file=sys.stderr)
        return 6
    if resp.status_code >= 300:
        print(f"cloud rescue: server rejected result (HTTP {resp.status_code}): {resp.text[:300]}", file=sys.stderr)
        return 7

    print(
        f"cloud rescue: job {args.job} rescued "
        f"({len(payload['rawText'])} chars, {len(payload.get('vlmFields', []))} field(s))"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
