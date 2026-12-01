# Harbour & Vine

Harbour & Vine is a fictional Melbourne wine bar and bottle shop with 18 staff
across Carlton and Fitzroy. This example uses a synthetic three-person subset
to rehearse an actual staff invitation, approval and bookkeeping export.

| Choice | Setting |
| --- | --- |
| Application | Harbour & Vine, burgundy `#762B45`, venue-specific claim guidance |
| Business | Harbour & Vine, `AUD`, `Australia/Melbourne` |
| Venue field | Enter Carlton or Fitzroy, stored on each allocation as Coaster's cost center |
| Receipt policy | Require a receipt at every amount by leaving **Receipts required above** empty. A missing receipt requires an explanation and manager acknowledgment. |
| Category | Venue supplies, example ledger code `6100` and tax code `GST` |
| Owner | Alice Tran, `owner@harbour-vine.example` |
| Manager | Leah Woods, `leah@harbour-vine.example`, select Manager |
| Staff member | Mia Rossi, `mia@harbour-vine.example`, Employee only, reports to Leah |

Start from the seed checkout that contains this guide. Create a separate
worktree with its own local data. To recreate the historical upgrade rehearsal
below, use `v0.1.1` in place of `HEAD` when creating the worktree.

```sh
git worktree add -b example/harbour-vine ../harbour-vine HEAD
git -C ../harbour-vine apply --index "$(pwd)/examples/harbour-and-vine/adaptation.patch"
cd ../harbour-vine
node scripts/edition-authoring/cli.mjs lock
node scripts/edition-authoring/cli.mjs check
git add sources.lock.json
git commit -m "Adapt Coaster for Harbour & Vine [skip ci]"
rer install
rer setup --owner-email owner@harbour-vine.example --owner-name "Alice Tran"
rer dev
```

Finish owner setup. In **Settings → Business**, enter the business name and
currency, choose Melbourne and clear the receipt threshold. Add the category
and then Leah and Mia in **People**. Invite each with the procedure in
[Team setup](../../docs/setup.md#people).

Use the employee session to make a claim titled **Service supplies**. Add a
purchase from **Paper Merchant** under **Venue supplies**, enter **Carlton** as
the venue, attach a synthetic receipt and submit. On Claims, check the venue on
the row and search for `Carlton`, which appears separately from the title.
Leah can approve through **Approvals**. The owner reviews a reimbursement batch
and downloads its accounting CSV. Check the `cost_center` column for `Carlton`.
A second purchase for a small amount without a receipt should request a
missing-receipt explanation on submission.

The branding JSON and business policy are existing configuration. The patch
changes the Lobby and claim copy, CSS, the installed shell, and the
claim summary and search because the seed has no setting for those surfaces.
The Venue field reuses the allocation cost center and accounting CSV column.
The example adds Melbourne to its own checkout's time-zone picker. There are
no new migrations or changes to the stock business defaults.

Follow [Backup and restore](../../docs/backup-and-restore.md) and
[Upgrading](../../UPGRADING.md) to verify the installation after staff have
used it. Preserve the exact adapted commit alongside the pre-upgrade archive.

## Release rehearsal

In the v0.1.1 → v0.1.2 rehearsal, the application edits merged cleanly.
The release updated the changelog, release metadata and package version.
Both sides updated different entries in `sources.lock.json`. Git merged
the file, then the lock command regenerated it and the lock check passed.
This release pair uses the same database schema.

The pre-upgrade archive restored into an empty v0.1.1 checkout with identical
portable data, including the receipt inbox object. The same employee email
recovered access to Mia’s claim after re-invitation. The upgraded copy
preserved the claim, approval, reviewed batch and exact receipt bytes.
Mia could file a new Fitzroy expense and still lacked access to another
person's claim and to the accounting export.
