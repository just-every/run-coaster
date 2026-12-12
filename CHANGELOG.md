# Changelog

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
