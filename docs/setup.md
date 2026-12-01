Before the first claim, the owner names the business, adds the expense categories and adds the people. The owner and admins manage these settings under **Settings**.

## The business

In **Settings**, under **Business**:

| Field | What it does |
|---|---|
| Business name | The business name shown with claims and policy. The installation wordmark is configured separately. |
| Currency | One currency for every claim; `USD` unless you choose another. It is fixed once claims exist. |
| Time zone | Choose a listed US zone or **Other IANA time zone** and enter a name such as `America/Toronto`. |
| Per diem per day | Leave it empty if you do not pay per diems. |
| Receipts required above | A purchase strictly above this amount needs a receipt or an explained policy exception. The generic default is 75.00 in the business currency. Leave it empty to require a receipt for every purchase. |
| Sales tax account and code | A receipt's sales tax, entered as part of its amount, posts on its own accounting line to this account and tax code. |

Choose **Save business**.

## Mileage rates

Mileage is priced at miles times the rate in force on the trip's date, to a tenth of a cent, and that rate is copied onto the expense. A new US business starts with the IRS standard business rates for each year (72.5¢ a mile from 1 January 2026). Under **Mileage rates**, add next year's rate with the day it takes effect when the IRS announces it, or change or remove one; expenses already entered keep their rate. A business in another currency adds its own rates.

## Expense categories

Add the categories your accountant expects. Each has a **Category name**, an **Account code**, a **Tax code** (for example `TAX` or `NON`) and an optional **Limit per expense**. The category name, account code and tax code travel with every accounting line. Claim rows show their category names, and the workspace search finds claims by those names.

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

Every employee needs an **Approving manager**, and can belong to a **Department** with a head. Then choose **Invite**: Coaster emails them a sign-in link. A person you untick **Active** for loses access at once, and so does any agent key they made; name a **Successor** to take over the claims waiting on them, their reports and their unsubmitted card charges.

## Then

People sign in and start claims. [Claims and receipts](/docs/claims) is the page to share with your team.
