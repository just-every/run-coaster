# Changelog

## 0.1.5 (4 Dec 2026)

- Build and run on `@runeditrun/rer` 0.2.194 with the matching Base
  agent-door conformance checks.
- Apply `0095_owner_mail_authority.sql` when updating from 0.1.4. The owner
  confirms their mailbox before deployed managed mail can be checked on an
  existing or restored installation.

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
