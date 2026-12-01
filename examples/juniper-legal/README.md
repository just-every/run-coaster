# Juniper Legal expenses

Juniper Legal is a fictional 25-lawyer employment-law firm in Toronto. Lawyers
and clerks submit hearing fees, mediation costs and office purchases. A
practice lead reviews the claims and finance reconciles the reimbursement
batch. Use an internal matter reference such as `JL-1042` in the claim title.
The example uses synthetic ledger codes. It leaves the assignment of real
accounts and tax codes to the firm's finance team.

## Start the branded workspace

From a fresh local Coaster checkout, activate `rer` by following the
[checkout launch instructions](../../README.md#run-it-locally), then run:

```sh
cp examples/juniper-legal/branding.json src/branding.json
rer dev
```

Open the local owner sign-in URL printed by `rer dev` and choose **Finish
setup**. The installed workspace has a spruce accent, the Juniper Legal
wordmark and a matter-reference reminder when opening **New claim**.

## Configure the firm

Use a fresh local database so the business currency can be chosen before the
first claim. Enter the values from [settings.json](settings.json) as the owner:

1. In **Settings → Business**, enter **Juniper Legal** and **CAD**. For **Time
   zone**, choose **Other IANA time zone**, then enter **America/Toronto**.
   Set **Receipts required above** to **25.00** and choose **Save business**.
   Coaster's generic threshold is 75.00. Juniper requires an attachment or a
   documented exception for purchases strictly over CAD 25.00. An approver
   must acknowledge an explained exception.
2. Under **Expense categories**, add **Hearing and Mediation Disbursements**
   with account **6240** and tax code **DISB**. Add **Office Supplies**
   with account **6500** and tax code **HST** for ordinary office costs.
3. Under **People**, add and invite Priya Chen (`lead@juniper-legal.test`,
   Manager), Rowan Bell (`clerk@juniper-legal.test`, Employee) and Alex Singh
   (`finance@juniper-legal.test`, Finance). Select Priya as Rowan's approver.
   To switch roles, open `/signin` in the browser where you opened the owner
   link and choose the person's account. Keep a separate browser profile for
   each role if you need them open at the same time. Use the local owner link
   to initialize each profile before choosing an account, and keep that link
   private.

As the employee, start a claim titled `JL-1042 tribunal filing`. Add a
purchase for CAD 35.00 using **Hearing and Mediation Disbursements**. Try
submitting without a receipt or explanation to see the exception. Attach a
synthetic receipt and submit. Find the claim from Claims by searching
`mediation`. Its row shows the expense category. As the assigned manager,
approve it. As finance, make and review a batch, then download its **Accounting
CSV**. The row has the category, account code, tax code and amount. Stop after
review and export for this walkthrough.

The example settings use Coaster's normal category and policy forms. The JSON
is reference data for the walkthrough and its test. For owner-authenticated
automation, send the business object to `POST /api/coaster/settings/business`
and each category object to `POST /api/coaster/settings/categories`. Use the
returned category ID when creating the expense's allocation. See
[Coaster API](../../API.md#people-native-session) for roles and request shapes.

Coaster still measures mileage in miles and schedules reminders against its
US business-day calendar. This example exercises receipt purchases, one
approval and reviewed CSV export.
