# Upgrade an adapted Coaster checkout

Keep your business code on its own branch with the upstream seed commit in its
history. Record the upstream tag you started from. Commit checked-in branding
and copy with the adaptation, and make business settings and people changes
through the app. Those records live in the database and therefore travel with
the archive independently of Git.

1. Read the new release notes and compare the old and new tags. Review
   migrations, pins and portability changes as well as files your business
   edited. Fetch from the seed repository with Git. In the commands below,
   `seed` is your remote for Coaster, and the two tags are examples. If you
   already have that remote, start with the fetch.

   ```sh
   git remote add seed https://github.com/just-every/run-coaster.git
   git fetch seed --tags
   git diff --stat v0.1.1..v0.1.2
   git diff --name-only v0.1.1..v0.1.2
   git worktree add -b review/coaster-upgrade ../coaster-upgrade HEAD
   ```

2. Follow [Backup and restore](docs/backup-and-restore.md) and demonstrate that
   the pre-upgrade archive restores in the new worktree while it still has the
   old adapted source. Start at `rer install` in the restore commands because
   this worktree is already ready for setup. Use a separate port and stop the rehearsal server
   before changing its source. Keep the original installation and archive
   available until you have checked the upgrade.

3. From the rehearsal worktree, merge the chosen release:

   ```sh
   git merge --no-ff --no-commit v0.1.2
   git status --short
   ```

   Reconcile business copy, configuration and any overridden code with
   upstream changes. Review even clean merges for changed assumptions.
   Preserve the names and bytes of every applied migration. If both sides
   added a migration at the same position, inspect the migration history
   before choosing a new name for a migration that has never been applied.

   If `sources.lock.json` conflicts, take the incoming lock as the starting
   point. Reconcile the source and stage it first, then run
   `node scripts/edition-authoring/cli.mjs lock` and
   `node scripts/edition-authoring/cli.mjs check`. For a setup manifest change,
   update its digest in `rer-project.json` before regenerating the source lock.
   Use the repository's generated-view commands for any contract changes.
   Regenerate and check the source lock after resolving and staging all source
   changes, even after a clean merge. Stage the regenerated files, inspect the
   staged diff and commit the merge.

4. In the rehearsal worktree, run `rer install`, then `rer setup` with its
   saved owner and port. Run the relevant tests and `rer check --profile
   first-party`. Start the app and repeat the checks for a staff member, an
   approver and a bookkeeping export. Stop the app and make a fresh archive
   at the new revision. A release with schema changes can legitimately
   produce different archive contents after migration. Check the original
   receipt bytes and the claims, decisions and batch totals that matter.

5. Apply the rehearsed revision to the business checkout during a maintenance
   window, with dev and preview stopped and writes paused. Repeat install,
   setup and the role and export checks. To roll back after data migration,
   recover the pre-upgrade archive in an empty checkout of its recorded
   source revision. Reconcile any writes made since that archive before using
   the recovered copy.

[Harbour & Vine](examples/harbour-and-vine/README.md) shows this workflow with
an actual seed release pair and a two-site business.
