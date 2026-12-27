# Changelog

## 0.1.7 — 2026-12-27

When an expense is split again after a claim is returned, the claim shows the earlier split beside the new one. Claims, bulk approvals and PDFs count expenses, parts and receipts, so one receipt split three ways still counts once. A returned claim says which revision its draft follows.

Keep rer 0.2.241 and your settings. No migrations.

To go back, serve v0.1.6 again on the same data and settings. Claims, receipts, splits and approvals stay. The earlier split, the part and receipt counts and the draft revision label go away until you return. PDFs already downloaded do not change.

## 0.1.6 — 2026-12-16

Claims and Approvals give more room to the list and the selected claim. Use Expense tools to reach receipt intake and expense forms, or Go to decision to jump to the review choices. Closing a form keeps your draft and flags errors that still need attention.

Back up the installation and keep the current build, private settings and local changes. Update from 0.1.5 and rebuild with the existing rer pin. No migrations are required. Check that Claims and Approvals open, that a draft survives closing and reopening its form, and that Go to decision focuses the review choices. To undo the update, serve the previous build with the same settings and stores.

## 0.1.5 — 2026-12-12

Business can verify the active Coaster owner with a signed request and revoke one agent access token without interrupting other sessions. Backups carry access denials and exclude installer grants. Uses rer 0.2.241. Owner mailbox verification now records proof on this installation.

Back up first and rehearse the listed migrations on a restored copy. Preserve private settings, customizations and the migration ledger. Verify owner sign-in and Business access. For backups older than a revocation, keep Business access disabled until all missing denials expire or are reapplied. Confirm the current owner mailbox on the destination before checking mail.

## 0.1.4 (4 Dec 2026)

- Use `rer setup --answers` to start with the company's name, expense
  categories and optional private roster.
- Use the authenticated expense agent door to read preparation context and
  draft claim or reimbursement proposals for human review. The upgrade
  initializes missing door state and preserves saved policy.
- Check deployed owner mail with `rer smoke`. Installations with mail disabled
  report a skip.
- Build and run on `@runeditrun/rer` 0.2.191. Follow the inherited Base
  instructions in `AGENTS.md` to adapt the seed and take later updates.

## 0.1.3 (1 Dec 2026)

Use the setup name on signed-in pages and in staff email.
Builds and installs on `@runeditrun/rer` 0.2.158.

## 0.1.2 (30 Nov 2026)

Release carries the site bundle for the Run Edit Run catalogue.

## 0.1.1 (26 Nov 2026)

- **Hosted setup.** Coaster adds a deployment specification and setup through the signed Business agent door. The owner can sign in with `rer signin` when outbound mail is off.
- **Expenses.** Coaster adds spend requests, approval rules and delegation, budgets, card matching, receipt intake, and accounting corrections.
- **Upgrade.** Apply the forward migrations listed in `RELEASE.json` and keep private settings and receipt storage with the archive. This release uses `@runeditrun/rer` 0.2.134.
