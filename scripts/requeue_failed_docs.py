#!/usr/bin/env python3
"""Bulk-requeue failed documents for another OCR pass.

POSTs /api/documents/:id/reprocess for every document currently in the
'failed' state. The server enqueues a fresh job per document and the worker
drains them at its own pace, so this script only paces the HTTP calls and
reports the outcome counts.

Examples:
  python scripts/requeue_failed_docs.py --dry-run
  python scripts/requeue_failed_docs.py --limit 25
  python scripts/requeue_failed_docs.py --delay 0.25
"""
import argparse
import json
import sys
import time
import urllib.error
import urllib.request


def fetch_json(url, timeout=120):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


def post(url, timeout=60):
    req = urllib.request.Request(url, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode('utf-8') or '{}')
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read().decode('utf-8') or '{}')
        except Exception:
            body = {}
        return e.code, body


def main():
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    ap = argparse.ArgumentParser(description='Requeue failed documents for another OCR pass.')
    ap.add_argument('--server', default='http://ocr.local:3000')
    ap.add_argument('--limit', type=int, default=0, help='max documents to requeue (0 = all)')
    ap.add_argument('--delay', type=float, default=0.15, help='seconds between POSTs')
    ap.add_argument('--status', default='failed', help='document status to requeue')
    ap.add_argument('--dry-run', action='store_true', help='report counts without POSTing')
    args = ap.parse_args()

    docs = fetch_json(args.server + '/api/documents')
    targets = [d for d in docs if d.get('status') == args.status]
    print(f"documents with status={args.status!r}: {len(targets)} (total documents: {len(docs)})")
    if args.limit > 0:
        targets = targets[:args.limit]
        print(f'limit applied -> {len(targets)}')
    if args.dry_run:
        for d in targets[:10]:
            print('  would requeue', d.get('id'), d.get('filename'))
        print('dry run: no POSTs sent')
        return 0

    counts = {'queued': 0, 'conflict': 0, 'missing': 0, 'error': 0}
    errors = {}
    for i, d in enumerate(targets, 1):
        status, body = post(f"{args.server}/api/documents/{d['id']}/reprocess")
        if status == 202:
            counts['queued'] += 1
        elif status == 409:
            counts['conflict'] += 1
        elif status == 404:
            counts['missing'] += 1
        else:
            counts['error'] += 1
            key = f"{status}: {str(body.get('error', ''))[:80]}"
            errors[key] = errors.get(key, 0) + 1
        if i % 25 == 0 or i == len(targets):
            print(
                f"{i}/{len(targets)} queued={counts['queued']} conflict={counts['conflict']}"
                f" missing={counts['missing']} error={counts['error']}",
                flush=True,
            )
        if args.delay > 0:
            time.sleep(args.delay)
    print('summary:', counts)
    for key, count in errors.items():
        print(' ', count, 'x', key)
    return 0


if __name__ == '__main__':
    sys.exit(main())
