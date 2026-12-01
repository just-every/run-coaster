Coaster’s local archive contains the supported business records in one file.
It includes business settings, categories, staff roles, claims, revisions,
decisions, history, reimbursement batches, imported records and receipt bytes
in both the database and the receipt inbox.

For bookkeeping, download the accounting and reimbursements CSVs under
**Batches** or **Exports**. To recover an installation or keep its underlying
evidence, use the archive. CSVs cover their selected batches or periods.

## Back up a local installation

From the checkout that runs the business, commit any source changes you intend
to recover, including branding in `src/branding.json`. Check that the working
tree is clean before recording its revision and exporting. Stop preview too
if it is running.

```sh
git status --short
git rev-parse HEAD
rer dev --stop
rer export --output exports/before-upgrade.rer
```

If stop reports a lifecycle error, retry
with `rer dev --stop --json` and check that the app has stopped before export.
Keep the archive and the exact source commit together in your private backups.
Keep the source available in your business repository.
The archive holds personal data and receipts. Restrict access to it.

Sign-in accounts, sessions, private configuration, provider
credentials and agent keys live outside the archive. Keep installation secrets
in your usual private storage. A restore needs fresh sign-in accounts and
requires you to reconnect providers and issue new keys. Use the original
owner's email when rehearsing a restore. Reuse staff email addresses when
inviting them back so they regain access to their existing records.

Export disables commercial card feeds and clears their scheduling and lease
state. It also marks sent QuickBooks Desktop requests as uncertain because
their responses may be missing. Reconnect the feeds and reconcile any such
requests in QuickBooks Desktop before sending them again.

This procedure covers local state. `rer export` in this checkout reads the
local database and object store. For a hosted installation, arrange custody
of its D1 and R2 resources with the hosting operator before making changes.

## Rehearse in an empty checkout

From the same business repository, create a separate worktree at the recorded
source revision. Use the backup's absolute path and an unused loopback port.
A running checkout can also occupy the next port for its run site:

```sh
git worktree add --detach ../coaster-recovery RECORDED_COMMIT
cd ../coaster-recovery
rer install
rer setup --owner-email owner@example.com --port 8791
rer import --input /absolute/private/path/before-upgrade.rer --yes
rer export --output exports/restored.rer
node scripts/compare-backups.mjs /absolute/private/path/before-upgrade.rer exports/restored.rer
rer dev
```

Use your actual owner email. Complete **Finish setup** in the browser. Check a
claim and its receipt, approval history and a reviewed batch. Invite one
restored staff member from **Settings → People** and verify their scope in a
separate browser context. Make the comparison before inviting staff or changing
settings, since those actions add history. When recovering an older source
revision without the comparison script, run the script from a current
checkout with its dependencies installed and give it absolute paths to both
archives. The comparison validates both archives as it reads them, then checks
the portable rows and their identifiers, binary contents and erasure checkpoint.
It exits 1 if the archives differ on any of those checks and 2 if either archive
fails integrity verification.

Import checks the archive before applying it and requires an empty business
database. If it refuses, keep the original copy and read the error before
retrying. When recovering after an erasure, use the latest archive. If you
need an older archive, also supply the latest erasure checkpoint with
`--journal /absolute/private/path/later.rer` so a restore cannot bring back
erased records.

For an upgrade or rollback procedure, see `UPGRADING.md` in the source checkout.
