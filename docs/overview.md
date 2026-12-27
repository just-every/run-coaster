Coaster runs employee expenses and reimbursement for one business. It is free and open source under the MIT license, and you run it yourself: on your own computer to try it, then on your own Cloudflare account for your team.

## How a claim moves

1. **Submitted.** An employee starts a claim, adds each expense with its receipt photo or PDF, mileage or per diem, and submits it to their approving manager.
2. **Approved.** The manager checks each expense and its receipt, and approves the claim, returns it for correction with a reason, or rejects it.
3. **Reimbursed.** Finance gathers approved claims into a batch that has to add up to the cent, downloads the accounting file for the bookkeeper and the reimbursements file for the bank, pays from the bank, and records the payment in Coaster.

Coaster never moves money. It keeps the record of what was claimed, who decided, and what was paid.

## Who does what

| Role | Sees and does |
|---|---|
| Employee | Their own claims: start, add expenses, submit, correct and resubmit. |
| Manager (approver) | Claims routed to them once submitted: approve, return or reject; the spend of everyone below them and of a department they head. |
| Finance | Submitted claims, policy and budgets, batches, the export files and recording payments. |
| Admin | People, departments, business settings and approval workflows; never payments. |
| Card admin | Statement cards and card spend; no claims. |
| Auditor | Reads every submitted claim, the history and audit packs; changes nothing. |
| Bookkeeper | Reads submitted claims and exports the files for the books; submits nothing. |
| Owner | Everything above but deciding claims, plus payment controls, retention and the move-in kit. |

One person can hold several roles and has the powers of all of them. Every employee has one approving manager, and nobody decides their own claim.

## What Coaster keeps

- Every receipt's exact bytes, never deleted and always downloadable.
- Every revision of a claim, every decision and every history line. You can read earlier revisions in **History**.
- Policy exceptions (no receipt, over a category limit, possible duplicates) with the employee's explanation, on the claim, the batch and the accounting file.

Suppose **Revision 1** of *Paper stand* comes back. The saved copy with the corrected heading *Paper stand — East Hall* belongs to the same claim. Its label reads **Saved draft after revision 1**. If you [resubmit that draft](/docs/claims#when-a-claim-comes-back), the corrected copy becomes **Revision 2**. *Paper stands* is a separate claim with its own history.

## Where to go next

- [Run Coaster on your computer](/docs/install) takes one command.
- [Set up your business](/docs/setup) covers the policy, categories and people.
- [Moving in from Expensify](/docs/moving-in) brings your past reports with you.
- The Coaster site is at https://run-coaster.com.
