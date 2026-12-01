Before the first claim, the owner names the business, adds the expense categories and adds the people. Everything here lives in **Settings**, and only the owner can change it.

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

## Add a searchable job or work-order code

Use **Settings → Accounting dimensions** for a controlled list of choices.
Under **Add a level**, name the field for your team, such as **Job code**,
and choose **Project** as the dimension type. Use **Choices and project owners**
to enter values one by one, or **Import coding CSV** to load a catalog. Under
**Category requirements**, choose the expense category and check
**Require Job code for this category**. Use **Required on every expense**
on the level only if every expense needs a code.

When someone adds an expense inside a claim, they select a value from the
named field. The Claims table shows the distinct project values from its
expenses under the claim number, and **Search claims** finds them. Reviewers
see the latest submitted value, even if the catalog choice is later renamed
or archived. Employees see their current expense choices while correcting
a returned claim.

The **Project** type feeds the `project` column in a reviewed batch's
accounting CSV or XLSX. Under **Batches → Exports**, finance can save an
accounting template with `project: Job code` on its own line to relabel the
column. The category's **Required fields** setting collects free-text
answers for policy review. See [Batches](/docs/batches) for the review and
download steps.

## People

Add each person with their **Name**, **Email** and **Roles**:

- **Employee** makes claims.
- **Manager** approves the claims of the people who report to them.
- **Finance** makes reimbursement batches, exports them and records payments.
- **Admin** manages people, departments, business settings and approval workflows, but never payments.
- **Card admin** assigns statement cards and reads card spend.
- **Auditor** and **Bookkeeper** read submitted claims; the bookkeeper exports the files for the books.

Every employee needs an **Approving manager**, and can belong to a **Department**
with a head. Choose **Invite** to send a sign-in link when hosted mail is
configured. In a local checkout, invitations appear in the `/signin` account
list in the browser that opened `RER_OPEN`.
Untick **Active** to revoke the person's access and their agent keys. Name a
**Successor** to take over the claims waiting on them, their reports and their
unsubmitted card charges.

## Set a reimbursement day

The owner can choose a weekday under **Settings → Payment controls →
Reimbursement day** and select **Save payment controls**. The schedule starts
off. It uses the **Business** time zone and creates a draft for finance to
review. Leave the day empty to keep batching manual. See
[Batches](/docs/batches) for timing, review and release.

## Then

People sign in and start claims. [Claims and receipts](/docs/claims) is the page to share with your team.
