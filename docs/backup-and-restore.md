An accounting CSV is a report for the bookkeeper. Use a `.rer` archive to
back up the local workspace. It carries portable business records, including
business settings, accounting dimensions and their values, payment schedules,
export templates, claims, revisions, decisions, batches and receipt bytes.

## Back up an adapted checkout

From the adapted checkout, stop the app before exporting:

```sh
rer dev --stop
rer preview --stop
rer export --output exports/pre-upgrade.rer
git rev-parse HEAD
git status --short
```

Keep the archive in private storage alongside the exact source revision that
produced it. Commit any intended source changes, such as branding and setup
copy, to the business's private source branch before the backup. Source files
are separate from the archive. Keep owner and provider configuration in the
business's secret store, separately from both Git and the archive. The archive
contains private receipts and employee details.

Coaster roles are restored by email. Use the original owner email on the
destination and have people sign in again. The archive excludes authentication
accounts and sessions, the local outbox, private settings, agent and API keys,
and provider connections. Restore disables scheduled program feeds until
their credentials and settings are reviewed. A sent QuickBooks Desktop request
with no response becomes uncertain; reconcile it in Desktop before reposting.
Keep integration configuration available for reconnection and reissue keys
where needed.

## Rehearse a restore

Use an empty checkout at the adapted commit that created the archive. A fresh
copy of the published Coaster seed can have a different schema and different
branding. Install the locked dependencies, then restore the archive before
entering business settings or creating claims:

```sh
rer install
rer import --input /absolute/private/path/pre-upgrade.rer --yes
rer setup
rer dev
```

Use the original owner's mailbox when setup prompts for it. In the running
copy, check the adapted name and copy, business settings, a known claim and
receipt, and a reviewed batch's accounting CSV. Compare the values and totals
with the source, including any custom columns. A fresh destination applies its
database migrations, which can take several minutes. Import checks the
archive's integrity and consistency before restoring. Use the refusal
diagnostic if the archive is rejected.

## Upgrade while retaining local data

Start with a verified restore rehearsal and keep the pre-upgrade archive and
its source revision. Stop dev and preview, integrate the seed update into
the business branch, and resolve any conflicts in source. Keep existing
numbered migrations byte-for-byte and add new schema changes as forward
migrations. If `sources.lock.json` conflicts, resolve the source files
first, then regenerate the lock using the commands in `AGENTS.md`. Review
the update for changed pins, settings, and migrations, then run the
following in the restored rehearsal checkout with its state still in place:

```sh
rer install
rer setup
rer dev
```

Keep the saved owner and origin when rerunning setup. Repeat the restore
checks after the upgrade, then stop the app and make a new archive with a
new filename. Apply the same source update and setup to the original checkout
after the rehearsal succeeds. To recover from an upgrade problem, restore
the pre-upgrade archive into another empty checkout at its original commit.
Keep the failed checkout available for diagnosis.

These commands cover local state. For a hosted installation, use the
provider's backup and recovery procedure for its database and receipt bucket.

`rer reset --yes` removes local state, including owner and private setup
files, and keeps the exports directory. Use a separate empty checkout for
restore testing so the original remains available.
