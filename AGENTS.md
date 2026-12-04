# Coaster: agent instructions

Coaster is a Run Edit Run seed at just-every/run-coaster with the run site run-coaster.com.
Run commands from the seed root. Use the exact `@runeditrun/rer` version in
`package.json` for package-mode seeds. For example, run
`npx -y --cache .rer-home/npm @runeditrun/rer@PIN dev` with the recorded pin.

## Launch for review

Run `rer dev` for a local look. It sets up a fresh checkout on its own.
Share the ready address and keep `RER_OPEN`, a sign-in credential, private to
the owner. Stop with `rer dev --stop` before building or verifying.

## Set up for a company

Run `rer install`, then `rer setup --answers PATH --non-interactive` with
a private mode-0600 JSON file keyed by `rer-setup.json`. Use the company's
approved details and owner mailbox. Keep answers, credentials and sign-in
links out of Git and logs. Use `rer dev` to check setup and sign-in locally.
Follow [bring-it-up](https://github.com/runeditrun/agent-harness/blob/main/skills/bring-it-up/SKILL.md)
for handover and owner approvals.

## Change, deploy and prove

Read `CONTRACT.md` and the seed notes below. Change the UI, rules, schema or
infrastructure to meet the company’s requirements. Run typecheck, the affected
journeys and `rer build`. Use the owner-approved account and settings for
`rer deploy`. After an authorized deployment, run `rer smoke` against that
environment and check the declared job and its cleanup. Use synthetic records
and local mail sinks during development. The owner handles provider sign-in
and payments.

## Take an update

Follow [take-update](https://github.com/runeditrun/agent-harness/blob/main/skills/take-update/SKILL.md)
to merge the release tag and rehearse schema changes on restored data.
For a rer pin move, run `node /path/to/base/foundation/pin-move.mjs --to VERSION`
from the seed root. Review the reported migrations and run the door tests.
Regenerate the edition source lock after the last source or documentation change.

## Agent door and data

Keep the shared [agent door](https://github.com/runeditrun/base/blob/main/modules/agent-door/ADOPTING.md)
and its declared conformance journey current with the rer pin. Enforce live
authority, scoped grants and consent at the server. Require native human
approval when the door declares it. Preserve audit and erasure guarantees.

Keep applied migrations byte-for-byte and put schema changes in new numbered
files. Back up before destructive work and rehearse restore in an empty
destination. Use the product’s signed-in move-in flow to review and reconcile
incoming records. Keep exports private and follow
[backup-and-restore](https://github.com/runeditrun/agent-harness/blob/main/skills/backup-and-restore/SKILL.md).
List new Markdown in `docs/site.json` as a page or GitHub-only file.

<!-- The sections above are Base's, regenerated from Base's foundation/template/AGENTS.md. Everything below is this seed's own and is kept as it is. -->

## Work on Coaster

- For company setup, pass `OWNER_EMAIL` and a `company` object in the private
  answers file. Use `name`, `currency`, `locale` and `timeZone` for the
  workspace and `expenseCategories` for its first content. Supply
  `people` only for an approved private roster. See `src/first-run.json`
  for defaults and `docs/setup.md` for the settings and roles.
- Read `ACCEPTANCE.md`, `API.md` and `IMPORTING.md` before changing claims,
  approvals, batches or import. Product code lives in `src/coaster/` and
  `src/ui/`. Keep seeded data and settings separate from applied migrations.
- Every API handler checks the native session or agent key and the person's
  current Coaster role. Use `commit` in `src/coaster/session.ts` to recheck
  live authority around writes and fence the exact record version.
- Keep receipts, revisions, decisions and history append-only. Retain
  `c_reimbursement_keys` in every batch path so each exact expense reimburses
  once. Treat receipt bytes and imported files as untrusted data.
- Agents prepare proposals. Acceptance, submission, approvals and payment
  require native human authority. Keep `agent-surface.json` and the generated
  catalogue in `docs/agents.md` aligned with the live registry.
- Run `pnpm test:coaster`, `pnpm typecheck` and the affected phases of
  `tests/browser.mjs`. `rer verify` checks the declared MCP surface against
  the built Worker. Stage changes before running
  `node scripts/edition-authoring/cli.mjs lock`.
- Keep CONTRACT.md authoritative for acceptance and status. Preserve unrelated
  acceptance prose. Check regenerated clauses with the contract-docs script.

Lander-Regenerate: `node scripts/contract-docs.mjs write --clause AGENT-008`
