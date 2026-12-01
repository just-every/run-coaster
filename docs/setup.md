Before the first claim, the owner names the business, adds the expense categories and adds the people. The owner and assigned admins can manage those records in **Settings**.

## The business

In **Settings**, under **Business**:

| Field | What it does |
|---|---|
| Business name | The name people see. |
| Currency | One currency for every claim; `USD` unless you choose another. It is fixed once claims exist. |
| Time zone | One of the US zones, for example Central (`America/Chicago`). |
| Per diem per day | Leave it empty if you do not pay per diems. |
| Receipts required above | A purchase above this amount needs a receipt: $75 to start, the IRS documentary-evidence line. Leave it empty to require a receipt for every purchase. |
| Sales tax account and code | A receipt's sales tax, entered as part of its amount, posts on its own accounting line to this account and tax code. |

Choose **Save business**.

## Mileage rates

Mileage is priced at miles times the rate in force on the trip's date, to a tenth of a cent, and that rate is copied onto the expense. A new US business starts with the IRS standard business rates for each year (72.5¢ a mile from 1 January 2026). Under **Mileage rates**, add next year's rate with the day it takes effect when the IRS announces it, or change or remove one; expenses already entered keep their rate. A business in another currency adds its own rates.

## Expense categories

Add the categories your accountant expects. Each has a **Category name**, an **Account code**, a **Tax code** (for example `TAX` or `NON`) and an optional **Limit per expense**. The account and tax codes travel with every accounting line, so the bookkeeper can import the file without retyping.

A limit is checked against the whole amount of an expense in that category, however it is split. An expense over its limit needs the employee's explanation before they can submit it.

Tick **Always needs a receipt** for a category whose purchases need one at any amount. A category named for lodging (Lodging, Hotel) always does, as the IRS requires.

To stop using a category, choose **Change** and untick **In use**. Past claims keep it.

## People

Add each person with their **Name**, **Email** and **Roles**:

- **Employee** makes claims.
- **Manager** approves the claims of the people who report to them.
- **Finance** makes reimbursement batches, exports them and records payments.
- **Admin** manages people, departments, business settings and approval workflows, but never payments.
- **Card admin** assigns statement cards and reads card spend.
- **Auditor** and **Bookkeeper** read submitted claims; the bookkeeper exports the files for the books.

Add a **Manager** first. The Manager role includes permission to submit their
own claims, so assign an approving manager if they will submit expenses too.
For a staff member who just submits expenses, leave
**Employee** selected on its own and select their **Approving manager**.
Choose **Add person**, then use **Invite** on that person's row. Saving the
person sets their Coaster role. Accepting the invitation activates their
sign-in account or, after a restore, connects their new account to the saved
role and records by email.

On a hosted installation, ask the person to open the newest invitation from
their inbox. Someone who has already accepted the invitation can sign in again
at `/signin` using the same email address.

For a local test, choose **Invite** first. Open the private `RER_OPEN` link
from plain `rer dev` in a separate browser profile or private window. Once the
workspace opens, go to `/signin` on the same origin and choose **Sign in as**
the invited person. This accepts their local invitation with its saved role.
Keep the owner tab in the original profile. Check the name in the app menu.
An employee-only account can create and see its own claims. **Approvals**,
**Batches** and business administration are unavailable to that account.
Hosted staff follow the email invitation.

To remove someone's access, choose **Change** and untick **Active**. Name a
**Successor** if they have open approvals, reports or unsubmitted card charges.

## Then

People sign in and start claims. [Claims and receipts](/docs/claims) is the page to share with your team.
