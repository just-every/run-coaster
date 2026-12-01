# Fernleaf Field Services

Fernleaf is a fictional 40-person Portland landscaping company. Its North
route maintains commercial grounds, its Southwest route services residential
sites, and its irrigation crew handles repairs. The office needs field
purchases coded to the job and a draft reimbursement batch on Wednesday
morning so finance can review it ahead of Friday payroll.

## Install the branding

Start with an empty Coaster checkout dedicated to the business. From its root,
apply the example's source changes before running setup or launching dev:

```sh
git apply --check examples/fernleaf-field-services/branding.patch
git apply examples/fernleaf-field-services/branding.patch
rer dev
```

Open the local sign-in link privately and finish the first-run confirmation if
prompted. The Lobby, sign-in and browser tab use the full name, the workspace
wordmark uses **Fernleaf**, and the green primary buttons and claim-entry instructions come
from the patch. The patch uses the existing `src/branding.json` name and
colour, the two theme stylesheets, and the workspace's wordmark and wording.
Keep the applied source changes on the business's branch so they travel with
that checkout. Regenerate its source lock using the commands in
`AGENTS.md` when committing the customization. The published Coaster site
has its own content and identity.

## Configure the workspace

1. Under **Settings → Business**, save **Fernleaf Field Services**, **USD** and
   **Pacific** (`America/Los_Angeles`). Enter `75.00` for **Receipts required
   above** to keep the standard threshold in this example.
2. Add the **Field supplies** category with account code `5100` and tax code
   `NONE`. Create departments for **North route**, **Southwest route** and
   **Irrigation**, then assign each crew's employee their crew lead as
   **Approving manager**. For a local trial, use one manager, one employee and
   one finance reviewer with the [local test roles](../../RUN-LOCALLY.md#test-people-and-roles).
3. Under **Accounting dimensions → Import a catalog**, upload
   [job-codes.csv](job-codes.csv). The codes represent a North route commercial
   site (`NE-041`), a Southwest route residential site (`SW-073`), and an
   irrigation repair (`IR-118`). Under **Category requirements**, choose
   **Field supplies**, check **Require Job code for this category** and choose
   **Save category dimensions**.
4. Under **Payment controls**, choose **Every Wednesday** for
   **Reimbursement day** and save. The first hourly run at or after 9:00
   Pacific creates the draft. A finance reviewer still reviews the total and
   an authorized person still releases the batch.
5. On **Batches → Exports**, save an **Accounting lines** template named
   **Fernleaf job costs**. Enter these lines in **Columns**:

   ```text
   claim: Claim
   category: Category
   project: Job code
   amount: Amount
   ```

## Check the claim and the backup

As the employee, make a claim titled **Irrigation repair supplies**, add an
expense in **Field supplies**, select **IR-118** in **Job code**, and attach a
sample receipt. In Claims, the code appears under the claim number. Search
for `ir-118` to find it. Submit it and have the crew lead approve it.

After the scheduled draft appears, or after finance creates a manual batch
for a local trial, review the batch total. Choose **Fernleaf job costs**
under **Accounting columns** and download the accounting CSV. Its **Job code**
column contains `IR-118` for the expense, with the same amount you reviewed.

Follow [Backup and restore](../../docs/backup-and-restore.md) to rehearse an
upgrade on a separate checkout. Use the same source revision with this
branding applied and verify the job code, receipt, Wednesday setting and
accounting template after restoring and again after updating the source.
The accounting dimension, schedule and template live in business data.
