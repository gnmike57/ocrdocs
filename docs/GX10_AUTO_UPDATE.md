# GX10 automatic updates

`ocr.local` is served by the systemd application on the GX10, not by the
Windows checkout. The live host therefore uses a small release manager rather
than serving whatever happens to be in a long-lived `dist/` directory.

## What is installed

The installer creates:

- `/home/flak3dd/ocrdocs-releases/<git-commit>/` — root-owned, read-only
  source, locked `node_modules`, and production `dist/` for one commit;
- `/home/flak3dd/ocrdocs-current` — an atomically switched symlink used by the
  server and worker units;
- `/home/flak3dd/ocrdocs` — persistent runtime data only (`.env`, `.env.worker`,
  `data/app.db`, uploads, and worker files are not replaced by a release);
- `/var/lib/ocrdocs-updater/` — root-owned previous/last-good release pointers,
  a pending-worker marker, and verified SQLite backups;
- `/usr/local/sbin/ocrdocs-auto-update` — the updater;
- `ocrdocs-update.service` and `ocrdocs-update.timer` — a root-owned systemd
  timer that checks every 15 minutes.

The updater obtains clean tracked files from the repository's `main` branch,
runs `npm ci`, the TypeScript check, and `npm run build` as an isolated
builder account that cannot read the runtime data, makes and integrity-checks a
SQLite backup, validates the server bundle, switches the symlink, restarts the
server, and waits for `/api/health` to report the new commit. If the health
check fails, it restores the durable previous release and restarts it. The
worker is refreshed only after its current `processing` jobs drain; a busy
worker is left running and retried by the next timer pass. The updater also
atomically refreshes its own script and validated systemd unit files from a
successful release, so a future updater fix does not require a second manual
deployment.

The timer follows the repository's `main` branch. That branch is a trusted
release channel: a maintainer who can push to it can cause code to run on the
GX10. Protect the branch and review pushes. The timer never runs
`apt`, `dgx_setup.sh`, or Python dependency installers; the existing GPU/Python
runtime remains separately managed.

## Install or repair it on the GX10

From a checkout of this repository, run on the GX10 as root:

```bash
sudo bash scripts/install_ocrdocs_auto_update.sh
```

The installer first points `ocrdocs-current` at the existing application, so
an unsuccessful first build does not take the live service down. It preserves
the host's existing queue/import policy and worker runtime drop-ins, then
starts one update synchronously and enables the timer.

Useful checks:

```bash
systemctl status ocrdocs-update.timer
systemctl list-timers ocrdocs-update.timer
readlink -f /home/flak3dd/ocrdocs-current
curl -s http://127.0.0.1:3000/api/health | python3 -m json.tool
journalctl -u ocrdocs-update.service -n 100 --no-pager
```

The `build_commit` in the health response must match the commit in the current
release. A browser refresh is not a deployment mechanism: if the live asset is
still old, inspect the updater log and the symlink rather than clearing site
data.

## Runtime data is a separate deployment artifact

Code releases never contain the corpus or the Medicare index. The live health
response includes a PHI-free `data` block with aggregate document counts and
Medicare source/import diagnostics. A `degraded` data block means the process
is alive but the authorised runtime data is missing or inconsistent; it is not
safe to interpret the UI's zero counts as an empty archive.

The expected persistent paths are:

- `/home/flak3dd/ocrdocs/data/app.db` — the live SQLite database;
- `/home/flak3dd/ocrdocs/data/medicare_index.json` — the source Medicare index;
- `/home/flak3dd/ocrdocs/data/headshots/index.jsonl` and its crop tree;
- `/home/flak3dd/ocrdocs/data/rear_licences/index.jsonl` and its private `assets/` tree (verified rear-side driver-licence evidence; never mixed with headshots).

Install or replace the Medicare source atomically, preserving ownership and
mode, then restart the server so the boot importer runs:

```bash
sudo install -o flak3dd -g flak3dd -m 640 /path/to/medicare_index.json \
  /home/flak3dd/ocrdocs/data/medicare_index.json.new
sudo mv -f /home/flak3dd/ocrdocs/data/medicare_index.json.new \
  /home/flak3dd/ocrdocs/data/medicare_index.json
sudo systemctl restart ocrdocs-server.service
```

When the live queue database already contains the same source bytes but a
weaker extraction, do **not** replace the database. Stop the updater timer,
server and worker, make a verified backup, and run the idempotent reconciler
from the active release:

```bash
sudo systemctl stop ocrdocs-update.timer ocrdocs-server.service ocrdocs-worker.service
sudo python3 /home/flak3dd/ocrdocs-current/scripts/reconcile_verified_corpus.py \
  --in /home/nick/llamaparse_bulk/results/rc_extract_verified_linux.jsonl \
  --db /home/flak3dd/ocrdocs/data/app.db \
  --backup /var/lib/ocrdocs-updater/backups/pre-corpus-$(date -u +%Y%m%dT%H%M%SZ).db \
  --apply --conflict-policy verified
sudo systemctl start ocrdocs-server.service ocrdocs-worker.service ocrdocs-update.timer
```

The reconciler joins by SHA-256 content hash, only loads `verif=ok` fields,
never overwrites approved/corrected human fields, promotes verified documents
from failed/queued to extracted, records aggregate audit counts in
`corpus_reconciliation`, and refuses to overwrite an existing backup. Run its
default dry-run first and inspect the JSON report. A failed post-commit
integrity check must be investigated before restarting the services.

After a corpus merge, audit the persisted critical formats as well:

```bash
sudo python3 /home/flak3dd/ocrdocs-current/scripts/audit_critical_fields.py \
  --db /home/flak3dd/ocrdocs/data/app.db
sudo python3 /home/flak3dd/ocrdocs-current/scripts/audit_critical_fields.py \
  --db /home/flak3dd/ocrdocs/data/app.db \
  --backup /var/lib/ocrdocs-updater/backups/pre-critical-$(date -u +%Y%m%dT%H%M%SZ).db \
  --apply
```

This never edits values or human corrections. It marks malformed BSB,
account-number and DOB candidates as warnings and exposes only aggregate counts
through `/api/health` under `data.criticalFields`; invalid values remain
reviewable rather than being fabricated into “valid” data.

### Verified rear-licence evidence

Rear-side licence cards are a separate evidence class, not headshots. After the
rear scanner has produced a final `index.jsonl`, run the hash-based bridge from
the build host (or the active release) against the live database:

```bash
python3 scripts/attach_rear_licences.py \
  --index /path/to/rear_licence_corpus/index.jsonl \
  --db /home/flak3dd/ocrdocs/data/app.db \
  --out /home/flak3dd/ocrdocs/data/rear_licences
```

Review the aggregate dry-run first, then repeat with `--apply`. The bridge
copies opaque card/page assets, writes `index.jsonl` and private
`provenance.jsonl`, and only assigns an identity when the complete source-file
hash matches exactly one app document whose current grouping has a reliable
name and DOB. Confirmed-but-unassigned and review occurrences are still written
with `assignmentState=unassigned` or `needs_review` and a null identity so a
reviewer can open them from `/api/unassigned/evidence`; they never enter an
identity gallery. It does not create identities, merge visual duplicates, or
expose the source path through the API. `--include-review` is reserved for
pages that a human has explicitly reviewed.

For a repeatable browser/DOM loop against a running site, start a disposable
Chrome profile with a CDP port and run `npm run audit:live`. The audit reports
only aggregate counts, bounded unassigned rendering, API timings, network
failures and console errors; it never prints names, filenames or patient rows.

## Manual update and rollback

Run one update immediately:

```bash
sudo systemctl start ocrdocs-update.service
```

The service fails closed: a GitHub outage, dependency failure, build failure,
or unhealthy new process leaves the current release serving. Durable
`previous-release` and `last-good-release` pointers, plus recent verified
SQLite backups, are kept under `/var/lib/ocrdocs-updater/`. The updater never
automatically restores the database during a code rollback, because doing so
could discard legitimate writes made after the backup. To inspect or restore a
specific release manually, stop the application services, point
`/home/flak3dd/ocrdocs-current` at a known release directory, run
`systemctl daemon-reload`, and restart `ocrdocs-server.service` and
`ocrdocs-worker.service`. Do not edit files inside a release directory; create
a new commit/release instead.

## Security and operational notes

- The updater stores no passwords or API keys. It uses the public GitHub
  repository and the existing runtime environment files; those files remain
  owned by `flak3dd` and outside every release directory.
- The source checkout used by the updater is disposable and separate from the
  live checkout. The updater never resets the persistent runtime directory.
- Keep the repository's `main` branch reviewed and push only intended commits.
  Anyone who can write that branch can cause the next scheduled deployment.
- Rotate the GX10 password and any tokens that have been pasted into chat or
  logs. The supplied password is not stored by this repository or installer.

## Temporary deploy channel: the on-host push repo (2026-10-03)

GitHub push from the owner's Windows machine is currently denied. The stored
HTTPS credential belongs to account `gnmike57`, which has no write access to
`ttfwap-lang/ocrdocs` (HTTP 403 on push), and the local `~/.ssh/id_ed25519`
key is not registered with any GitHub account (`git@github.com: Permission
denied (publickey)`). Until GitHub access is restored, deployments go through
a bare repository on the GX10 itself:

- `/etc/systemd/system/ocrdocs-update.service.d/repo.conf` pins
  `OCRDOCS_UPDATE_REPO=/home/nick/ocrdocs-push.git`. The drop-in is
  documented on the host as temporary; remove it after GitHub access works
  (the updater then falls back to the public GitHub URL from the installer).
- Push a checkout with: `git push gx10:/home/nick/ocrdocs-push.git main`
  (the `gx10` ssh alias in `~/.ssh/config` provides user/key; mDNS or the
  LAN IP both work).
- The 15-minute `ocrdocs-update.timer` fetches, builds in the isolated
  builder account, health-gates and promotes atomically; a cycle takes
  roughly 2-4 minutes after the tick.
- Watch progress with `sudo tail -f /var/log/ocrdocs-auto-update.log` and
  confirm `build_commit` in `/api/health` matches the pushed HEAD.

Everything else about the updater (builder isolation, SQLite backup,
health gate, rollback, worker drain) is unchanged and continues to apply.
