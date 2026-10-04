"""Delete a person's documents from the corpus, permanently. Backs up first.

The identities API derives people live from `documents` + `fields`, so removing
one means removing their documents: every dependent row (fields, extractions,
jobs, reconciliation) plus every file that exists only for them -- the originals,
their thumbnails, and the rear-licence card/page assets their occurrences
reference.

Dry-run by default: without --apply nothing at all is written, and the plan is
printed for review. With --apply the script first takes a consistent SQLite
backup through sqlite3's online backup API (safe while the server holds the
database open and is writing), verifies it, then deletes in one transaction.

Rear-licence assets are content-hash named and can legitimately be shared between
occurrences, so an asset is only unlinked when no occurrence outside the deleted
set still references it.

  python delete_identity_documents.py --db data/app.db --data-root data \\
      --document-id 3897631e-6df7-40e0-b784-15cbb4899347 \\
      --document-id 9e503aab-1b6d-410d-b5fc-108fbfb39a41 [--apply]

The server caches the derived groups in-process, so restart the app after
applying (systemctl restart ocrdocs-server) for the person to disappear from the
API.
"""
import argparse
import json
import os
import sqlite3
import sys
import time

# Tables that hang off a document, and the column linking them to one. `fields`
# is reached through its extraction, so it is counted and deleted separately.
DOC_TABLES = (
    ("jobs", "document_id"),
    ("extractions", "document_id"),
    ("corpus_reconciliation", "document_id"),
)
BACKUP_LABEL = "delete-identity"


def marks(docs):
    return ",".join("?" * len(docs))


def document_rows(con, docs):
    """The documents to delete: (id, filename, original_path, status) rows."""
    return con.execute(
        f"select id, filename, original_path, status from documents where id in ({marks(docs)})",
        docs,
    ).fetchall()


def count_rows(con, table, column, docs):
    return con.execute(f"select count(*) from {table} where {column} in ({marks(docs)})", docs).fetchone()[0]


def count_field_rows(con, docs):
    return con.execute(
        "select count(*) from fields where extraction_id in "
        f"(select id from extractions where document_id in ({marks(docs)}))",
        docs,
    ).fetchone()[0]


def load_occurrences(path):
    """Every JSON object in a .jsonl sidecar with its line index; missing file = none."""
    out = []
    if not os.path.exists(path):
        return out
    with open(path, encoding="utf-8") as fh:
        for i, line in enumerate(fh):
            line = line.strip()
            if line:
                out.append((i, json.loads(line)))
    return out


def rear_licence_files(data_root, docs):
    """Assets to unlink and shared assets to keep, plus the sidecars to rewrite."""
    root = os.path.join(data_root, "rear_licences")
    index = load_occurrences(os.path.join(root, "index.jsonl"))
    doomed = [r for _, r in index if r.get("documentId") in docs]
    survivors = [r for _, r in index if r.get("documentId") not in docs]

    unlink, keep_shared = [], []
    for rec in doomed:
        for key in ("cardAsset", "pageAsset"):
            rel = rec.get(key)
            if not rel:
                continue
            if any(s.get(key) == rel for s in survivors):
                keep_shared.append(rel)
            else:
                unlink.append(os.path.join(root, rel))
    sidecars = [os.path.join(root, n) for n in ("index.jsonl", "provenance.jsonl")]
    return sorted(set(unlink)), sorted(set(keep_shared)), sidecars


def backup(db, data_root):
    """A consistent copy of the live database, verified, before anything is deleted."""
    backups = os.path.join(data_root, "backups")
    os.makedirs(backups, exist_ok=True)
    dst = os.path.join(backups, f"{BACKUP_LABEL}-{time.strftime('%Y%m%d-%H%M%S')}.db")
    src = sqlite3.connect(db)
    try:
        with sqlite3.connect(dst) as out:
            src.backup(out)
            verdict = out.execute("pragma integrity_check").fetchone()[0]
            pages = out.execute("pragma page_count").fetchone()[0]
    finally:
        src.close()
    return dst, verdict, pages, os.path.getsize(dst)


def apply(db, data_root, docs):
    """One transaction: dependent rows first, then the documents themselves."""
    con = sqlite3.connect(db)
    try:
        with con:  # commits on success, rolls back on any error
            removed = {}
            cur = con.execute(
                "delete from fields where extraction_id in "
                f"(select id from extractions where document_id in ({marks(docs)}))",
                docs,
            )
            removed["fields"] = cur.rowcount
            for table, column in DOC_TABLES:
                cur = con.execute(f"delete from {table} where {column} in ({marks(docs)})", docs)
                removed[table] = cur.rowcount
            cur = con.execute(f"delete from documents where id in ({marks(docs)})", docs)
            removed["documents"] = cur.rowcount
    finally:
        con.close()
    return removed


def drop_sidecar_lines(path, docs):
    """Rewrite a .jsonl sidecar without the lines belonging to the deleted documents."""
    if not os.path.exists(path):
        return 0
    kept, dropped = [], 0
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.strip() and json.loads(line).get("documentId") in docs:
                dropped += 1
            else:
                kept.append(line)
    if dropped:
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.writelines(kept)
        os.replace(tmp, path)
    return dropped


def main(argv=None):
    ap = argparse.ArgumentParser(description="Permanently delete a person's documents and everything derived from them.")
    ap.add_argument("--db", required=True, help="app.db to edit")
    ap.add_argument("--data-root", required=True, help="data dir holding thumbs/ and rear_licences/")
    ap.add_argument("--document-id", action="append", required=True, help="document id to delete (repeatable)")
    ap.add_argument("--apply", action="store_true", help="actually delete; without it this is a dry run")
    args = ap.parse_args(argv)

    docs = args.document_id
    if not os.path.exists(args.db):
        sys.exit(f"database not found: {args.db}")

    con = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    try:
        rows = document_rows(con, docs)
        if len(rows) != len(docs):
            found = {r[0] for r in rows}
            sys.exit(f"missing document ids: {sorted(set(docs) - found)}")
        counts = {t: count_rows(con, t, c, docs) for t, c in DOC_TABLES}
        counts["fields"] = count_field_rows(con, docs)
        counts["documents"] = len(rows)
    finally:
        con.close()

    unlink, keep_shared, sidecars = rear_licence_files(args.data_root, docs)
    files = [original_path for _, _, original_path, _ in rows]
    files += [os.path.join(args.data_root, "thumbs", f"{d}.webp") for d in docs]
    files += unlink

    print("PLAN -- documents:")
    for did, name, path, status in rows:
        print(f"   {did}  {name}  status={status}  original={path}")
    print("PLAN -- rows to delete:", ", ".join(f"{t}={n}" for t, n in counts.items()))
    print("PLAN -- files to delete:")
    for f in files:
        size = os.path.getsize(f) if os.path.exists(f) else 0
        print(f"   {f}  exists={os.path.exists(f)}  size={size}")
    for f in keep_shared:
        print(f"   KEEP (shared with a surviving occurrence): {f}")
    print("PLAN -- sidecar lines to drop: the index.jsonl + provenance.jsonl entries for these documents")

    if not args.apply:
        print("\nDRY RUN -- nothing written. Re-run with --apply to delete.")
        return 0

    dst, verdict, pages, size = backup(args.db, args.data_root)
    print(f"\nBACKUP {dst}  integrity={verdict}  pages={pages}  bytes={size}")
    if verdict != "ok":
        sys.exit("backup failed its integrity check; nothing deleted")

    removed = apply(args.db, args.data_root, docs)
    print("DELETED rows:", ", ".join(f"{t}={n}" for t, n in removed.items()))

    gone = 0
    for f in files:
        if os.path.exists(f):
            os.remove(f)
            gone += 1
        else:
            print(f"   already absent: {f}")
    print(f"DELETED files: {gone}")
    for path in sidecars:
        print(f"SIDECAR {os.path.basename(path)}: dropped {drop_sidecar_lines(path, docs)} line(s)")
    print("\nDONE. Restart the app so its in-process identity cache is rebuilt.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

