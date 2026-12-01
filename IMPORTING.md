# Moving in from Expensify

Coaster's first move-in kit brings past Expensify reports and their expenses in
as read-only history. Imported reports never become claims to approve, batch or
pay. Coaster keeps them to show what was claimed before and to flag an expense
someone claims again (same employee, date, merchant and amount) as a possible
duplicate.

The kit runs on Base import-kit: **Preview** reads the file and writes nothing;
**Import** applies exactly the previewed bytes and mapping (a changed file or
mapping is refused until previewed again) and keeps the original file; **Undo**
reverses the import. Jobs belong to the owner role, so a restored installation's
owner can still undo them.

## Download a Current view CSV from New Expensify

In the English web app, open **Spend → Expenses** with grouping off. Under
**Display → Edit columns**, include `Transaction ID`, `Date`, `From`,
`Merchant` and `Amount`. You can also include `Long Report ID`, `Status`,
`Category`, `Category GL code`, `Tag`, `Description` and `Receipt`. Filter
to the workspace you're moving, select its expenses and download
**Export → Current view**. Upload the CSV directly so the long transaction
IDs keep their original digits. [Expensify export instructions](https://help.expensify.com/articles/new-expensify/reports-and-expenses/How-to-Export-Expenses)

As the Coaster owner, open **Move in → Import a file**, choose **Current
view expense CSV** and select the file and date format. Confirm the business
currency for amounts without ISO currency codes. Preview, enter the employee
email for each display name in `From`, then preview again and import. If two
employees share a display name, filter and export their expenses separately
so you can map the name to the correct employee each time.

The file becomes read-only expense history, including credits and any report
ID or receipt reference present. Preview lists extra columns retained only in
the original CSV. Exclude banking or full card-account columns before exporting.
Use the report template below for full report records and receipt images.
Identical rows with the same transaction ID are counted once. Preview flags
transactions already in history. Conflicting duplicates and invalid rows block
import and show their row numbers. Reusing a transaction ID with different data
or switching formats for an overlapping transaction requires resolving the earlier import.
Each UTF-8 file can contain up to 2 MB and 2,000 expense rows in the business's
currency. For larger jobs, use **Resume** or **Continue undo** in **Imports**
until the job finishes.

## Export the file from Expensify

For full report history, Coaster reads a custom export template built from the
field names in Expensify's documented
[report export template](https://integrations.expensify.com/Integration-Server/doc/export_report_template.html).
In Expensify Classic, create a custom export template (or use the Integration
Server's report exporter) with this header row and one row per expense:

```
reportID,reportName,accountEmail,managerEmail,status,submitted,approved,reimbursed,transactionID,created,merchant,amount,currency,category,categoryGlCode,tag,comment,reimbursable,billable,isDistance,units.count,units.rate,receiptID,receiptFilename,receiptObject.url
```

Each column holds the documented field of the same name (`report.reportID`,
`expense.merchant`, `expense.receiptObject.url` and so on). Write `amount` as a
positive decimal in the report currency (Expensify stores cents; divide by 100),
and dates as `YYYY-MM-DD`, `DD/MM/YYYY` or `MM/DD/YYYY` (choose which in Coaster).

Required columns: `reportID`, `reportName`, `accountEmail`, `status`,
`transactionID`, `created`, `merchant`, `amount`, `currency`. Other listed
columns are optional; any further column is kept in the original file and
reported as not mapped.

`tests/fixtures/expensify-report-template.csv` is a synthetic file in this shape.

## What the preview checks

- every row has a report and a unique transaction, a real date and a positive amount;
- every amount is in the business currency (one currency per business);
- every Expensify report status is mapped to Coaster history (Open, Submitted,
  Approved, Reimbursed, Closed); Coaster suggests the obvious ones;
- each report's fields are the same on all its rows.

Any error blocks the import and is listed by row. Credits and refunds (negative
amounts) are not imported. Receipt images are not fetched: Coaster makes no
calls to Expensify, so the receipt URL and file name are kept as references.

Limits: 2 MB and 2,000 expenses per file; larger histories import in several files.

# Card history from Ramp, Brex and Navan

Card charges from a Ramp, Brex or Navan transaction export come in as
read-only history with their memos, coding and receipts (MOVE-004). Like
Expensify reports they never become claims: Coaster keeps them to show what
was spent (and refunded) on cards before and to flag an out-of-pocket expense that repeats a
card charge (same employee, date, merchant and amount) as a possible duplicate.

On **Move in**, choose the tool, the CSV and the receipt files the CSV names,
and the date format; preview, import and undo work as for Expensify. The CSV
and every receipt are kept byte for byte with the import.

Coaster reads these columns (any other column is kept in the original file and
reported as not mapped). Required: the transaction id, date, employee email,
merchant, amount and currency columns; optional: memo, category, GL code and
receipt file.

| Tool | Transaction id | Date | Employee | Merchant | Amount | Currency | Memo | Category | GL code | Receipt file |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Ramp | `Transaction ID` | `Transaction Date` | `User Email` | `Merchant Name` | `Amount` | `Currency` | `Memo` | `Ramp Category` | `Accounting Category` | `Receipt File` |
| Brex | `Transaction ID` | `Posted Date` | `Card Member Email` | `Merchant` | `Amount` | `Currency` | `Memo` | `Category` | `GL Account` | `Receipt File` |
| Navan | `Transaction ID` | `Transaction Date` | `Employee Email` | `Merchant` | `Amount` | `Currency` | `Description` | `Expense Type` | `GL Code` | `Receipt File` |

These are the columns Coaster expects; rename a tool's export headers to them
if your export names a column differently. `tests/fixtures/ramp-transactions.csv`
is a synthetic file in the Ramp shape. Coaster makes no calls to Ramp, Brex or
Navan.

Refunds and credits (negative amounts) come in as history with their negative
amount, so a later card feed can match them too. A row naming a receipt file
you did not add, a repeated transaction id, a bad date or amount, an employee
that is not an email address, blocks the import and is
listed by row. Foreign currencies convert under CLAIM-003 after the owner enables ECB conversion; original amount/currency and rate/source/date remain with each history row. Receipt files
no row names are listed and left out.

Limits: 2 MB and 2,000 charges per CSV, 50 receipt files of up to 1.5 MB each
per import, 8 MB per request.

# Expense history from Emburse

Expense lines from Emburse's Certify, Chrome River and Abacus report exports
come in the same way, as read-only history with their report, approver,
coding and receipts (MOVE-003). On **Move in**, choose the Emburse product,
the CSV of report expense lines and the receipt files it names, and the date
format; preview, import and undo work as for the card tools, and the CSV and
every receipt are kept byte for byte with the import. A later expense claimed
again (same employee, date, merchant and amount) is flagged as a possible
duplicate naming the imported expense.

Required: the expense id, date, employee email, merchant, amount and currency
columns; optional: report id, approver email, description, category, GL code
and receipt file. An approver that is not an email address blocks the import
like the other row errors above.

| Product | Expense id | Report | Date | Employee | Approver | Merchant | Amount | Currency | Description | Category | GL code | Receipt file |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Certify | `Expense ID` | `Report ID` | `Expense Date` | `Employee Email` | `Approver Email` | `Vendor` | `Amount` | `Currency` | `Description` | `Category` | `GL Code` | `Receipt File` |
| Chrome River | `Line Item ID` | `Report ID` | `Transaction Date` | `Employee Email` | `Approver Email` | `Merchant` | `Amount` | `Currency` | `Business Purpose` | `Expense Type` | `GL Account` | `Receipt File` |
| Abacus | `Expense ID` | `Report ID` | `Date` | `User Email` | `Approver Email` | `Merchant` | `Amount` | `Currency` | `Description` | `Category` | `GL Code` | `Receipt File` |

Rename an export's headers to these if it names a column differently.
`tests/fixtures/certify-expenses.csv` and `tests/fixtures/chromeriver-expenses.csv`
are synthetic files in the Certify and Chrome River shapes. Users, categories and ordered approval chains move in through the reviewed
configuration envelope below. Coaster makes no calls to Emburse.

## Emburse Nexonia detailed Expenses CSV

In Nexonia, go to **Reporting → Create Report**, choose **Expenses**, and set
**Summary** to **No**. Use the column names below as the CSV labels. Leave the
report header and footer blank, with the column labels on the first row and
one row per expense item. Then use **Actions → Run**, choose the people and date
range you want, select **CSV**, and download the generated file in UTF-8.
[Create a report](https://help.nexonia.com/hc/en-us/articles/115003668667-How-To-Create-Reports) ·
[Nexonia's expense columns](https://help.nexonia.com/hc/en-us/article_attachments/115007595267) ·
[Run and download the report](https://help.nexonia.com/hc/en-us/articles/115002472228-How-To-Run-Reports)

- Required columns are **ID** (expense item ID), **Expense Report - ID**,
  **Transaction Date**, **User - Email Address**, **Original Amount** and
  **Item Currency**. Select **Original Amount** and **Item Currency** together
  to export the amount and currency before conversion.
- Optional columns are **Card Transaction Vendor**, **Memo**, **Expense Category -
  Name**, **Account - Code**, **Expense Report - Title**, **Status** and **Paid By**.
  Leave card numbers and bank details out of the export.

In Coaster, sign in as the owner and open **Move in → Expense history from
Emburse → Nexonia**. Upload the CSV, choose its date format (defaults to
**MM/DD/YYYY**), preview, and import. Coaster keeps the expense lines and their
source report IDs as read-only history. This export covers expense history only.
Keep Nexonia's receipt images and account configuration separately. Preview
names extra columns kept only in the original CSV. Exact repeats within a file
are flagged and skipped. Preview counts identical rows already in history and
blocks a changed row with a previously imported expense ID. Use the same
columns and date format when exporting overlapping ranges. Foreign amounts
use the owner-enabled ECB conversion and keep their original amount, currency
and rate. Download the original CSV or undo the job under **Imports**.
[Synthetic example](tests/fixtures/nexonia-expenses.csv)

## Emburse people, categories and ordered approval chains

Choose **Emburse configuration JSON** on Move in after translating the product's
people/category/approval exports into this envelope. Expense CSVs and receipts
continue through the history importer above; configuration imports are reviewed
and undone separately. The JSON file's exact bytes are retained as an original.
Each source row has an opaque random UUID `key`, saved with the export for later
imports. A key must never contain a name, email or upstream identifier.
Replace the angle-bracket placeholders below with separately generated random UUIDs;
references to a person reuse that person's row UUID.

```json
{
  "members": [
    {"key":"<employee-row UUID>", "email":"employee@example.com", "name":"Employee", "employee":true},
    {"key":"<manager-row UUID>", "email":"manager@example.com", "name":"Manager", "employee":true, "manager":true}
  ],
  "categories": [
    {"key":"<category-row UUID>", "name":"Supplies", "accountCode":"6500", "taxCode":"NONE"}
  ],
  "chains": [
    {"key":"<chain-row UUID>", "employee":"<employee-row UUID>", "steps":["<manager-row UUID>"]}
  ]
}
```

A preview writes nothing and returns `summary.crosswalk`, from source row UUIDs
to native random UUIDs. The screen keeps that exact crosswalk for commit. API
callers send it back as `mapping.crosswalk`, with the reviewed fingerprint.
To reuse a native person or category, choose it explicitly in the screen or
provide its `member_id`/`id` in that crosswalk. Names and addresses never infer a
match: a collision refuses until explicitly mapped. Previously imported keys
reuse their saved crosswalk; changing it is refused. Existing mapped people and
categories retain their native values, roles and access. Additional row fields
are named as unmapped and kept in the original.

New people have random UUID member identities, remain inactive and receive no
invitation or access. Activate and invite them explicitly in Settings. A chain
has one employee and distinct ordered managers, with no self-approval. Once all
its managers are active, a submitted claim freezes that exact chain: each step
approves the submitted revision in turn, only the last makes it reimbursable,
and automatic approval never skips the chain. Delegation substitutes the current
step. A correction uses the then-current configured chain; reopening approval
restarts its frozen chain. Partial holds are available at the final step only;
held expenses go through submission again.

Undo removes unchanged configuration unless native claims or other live records
need it, preserving activated/edited people, used categories and frozen chains;
the undo report explains retained rows. Erasure withdraws affected originals and
retires the erased person's import records, so undo and reimport cannot restore
their identity. Configuration: at most 500 rows of each kind, 20 managers per
chain, within the 8 MB request limit.

# Expense history from Sage Expense Management

In Sage Expense Management (formerly Fyle), an admin selects the expenses in
**Business Expenses**, then chooses **Export → CSV → Custom export
configuration**. Include column headers and use one row per expense with dates
formatted as `MM/DD/YYYY`. Select the fields below and set their column
headers to these names in the export configuration. Download the CSV from the
export email and upload it directly. [Sage's export instructions](https://www.fylehq.com/help/en/articles/1918176-exporting-expenses-from-sage-expense-management)

| Required header | Sage field |
| --- | --- |
| `Expense ID` | The individual expense ID |
| `Date of Spend` | The transaction date (Spent On) |
| `Employee Email` | The expense owner's email |
| `Merchant` | The expense merchant. Values may be blank for mileage or per diem. |
| `Amount`, `Currency` | The expense amount and its matching currency code. Use a decimal amount and a three-letter currency code. |

You can also include `Purpose`, `Category`, `Report Number` and `State`.
Preview names additional columns that are kept in the original CSV but are
unavailable as Coaster history fields. Omit banking fields and full card numbers.

In Coaster, open **Move in → Expense history from Sage Expense Management**.
Choose the file, select the date format, and click **Preview Sage export**.
Resolve any row errors, then click **Import**. Overlapping exports reuse
unchanged rows with the same Sage expense ID. If a previously imported row
has changed, preview asks you to remove that row from the new file or undo
the earlier import before replacing it. **Imports** lets you download the
original CSV byte for byte and undo the import. For a large file, use **Resume**
to finish an import or **Continue undo** to finish reversing one. Member erasure withdraws
affected originals and prevents the erased expense IDs from returning.

Expenses are retained as read-only history. Receipt links stay in the original
CSV and are never fetched. The import creates no claims, payments or receipt
attachments. For foreign expenses, enable ECB conversion in Settings. Each
UTF-8 CSV can hold up to 2 MB and 2,000 expenses. The test export is synthetic.

# Statement file import (OFX, QFX and CSV credit-card statements)

Statement file import brings a credit-card statement you downloaded into Coaster
as company-card expenses. It is the recovery path for a card with no program
feed, and it is not a feed, a connection, a daily file or a provider check: no
issuer, Plaid or partner account is involved, nothing leaves the installation,
and no real issuer's file has been imported yet. The owner, an admin or finance imports
(**Statements** door: `POST /api/coaster/statements/preview`, `.../commit`,
`.../:id/undo`); the owner, an admin or a card admin assigns each card by issuer
label and last four (`POST /api/coaster/statements/cards`). Agent keys are refused.

## Formats read, and nothing else

- **OFX 1.x (SGML) and 2.x (XML) credit-card statements**: a
  `CREDITCARDMSGSRSV1/CCSTMTTRNRS/CCSTMTRS` with `CURDEF`, `CCACCTFROM/ACCTID`
  and `BANKTRANLIST` (`DTSTART`, `DTEND`, `STMTTRN` with `TRNTYPE`, `DTPOSTED`,
  optional `DTUSER`, `TRNAMT`, `FITID`, `NAME` or `PAYEE/NAME`, `MEMO`, optional
  `CURRENCY` or `ORIGCURRENCY`). QFX is OFX with Intuit headers. Bank,
  investment and other message sets are refused, and so is any `BANKID`,
  `BANKACCTFROM` or `BANKACCTTO` (no bank account or routing number is accepted).
  Negative `TRNAMT` on a `DEBIT` or `POS` is a purchase; `CREDIT` is a refund;
  `PAYMENT`, `FEE`, `SRVCHG` and `INT` rows are never expenses.
- **CSV with an explicit mapping**: `dateFormat` (`YYYY-MM-DD`, `MM/DD/YYYY` or
  `DD/MM/YYYY`), `sign` (`purchases-negative` or `purchases-positive`),
  `postedDate`, `description` and `amount` columns, a `card` column (its last
  four digits are used) or `wholeFileLast4` for a one-card file, and optional
  `transactionDate`, `transactionId`, `currency`, `status` (pending or
  authorized rows are skipped) and `type` (`sale`, `purchase`, `debit`, `pos` are
  purchases; `credit`, `refund`, `return` credits; `payment`, `fee`, `interest`
  never expenses; any other type is skipped). A `cardholder` column may be mapped
  to be shown but is never used to assign a card.

Files may be up to 1.5 MB and 1,000 rows, with at most 150 new charges per
import, and must be in the business's currency.

## Card numbers are never kept

Only the last four digits of a card are written anywhere. A full number in
`ACCTID` or the CSV card column is replaced by asterisks and its last four in
memory, before anything is stored, and the retained original is that masked
file, labelled "card numbers masked" with its own SHA-256. This outranks keeping
the file byte for byte. Download it from `GET /api/coaster/statements/:id/file`.

Compact, spaced and hyphenated copies of the supplied account number, including
leading digits left visible in a partially masked account, are masked
before transaction identifiers, descriptions, memos or preview diagnostics are
derived. Export retains the masked bytes with their size and digest. Restore
checks those values and refuses an unmasked statement original while staging,
before writing any destination row or object; valid masked originals restore
without changing a byte. Number-shaped uploaded filenames are also redacted to
their last four digits before truncation, persistence, history or download.
Restore accepts the same whitespace in OFX account tags and account values as
the statement importer, and refuses unsafe filenames as well as unsafe bytes.

## Preview, commit and undo

Preview writes nothing. It names the statement period, each card and who it is
assigned to, the importable purchases and total, credits, excluded rows (with
the reason), repeats, possible duplicates and errors, and returns a fingerprint.
Commit must carry the same file, mapping, issuer, starting category (an active
category; coding stays editable), cost center, excluded cards and included rows
plus that fingerprint, and applies exactly what was previewed. A card that is not
assigned to an active employee blocks commit until the owner assigns it, or you
exclude it (the exclusion is recorded).

- The same file and choices import nothing a second time unless the earlier
  import was undone. Each row is keyed by its card and `FITID` (CSV: its
  transaction id, otherwise posted date, amount, description and occurrence), so
  an overlapping later file never creates a charge twice. A row that matches an
  earlier charge by card, posted date, amount and description under another id
  is flagged and left out unless included, and a row matching imported Ramp,
  Brex or Navan history is not created.
- Each purchase becomes one company-card expense on its cardholder's own draft
  automatic report for the expense month. The company paid it: it never adds to a
  claim's reimbursable total, a batch or either reimbursement file. Its merchant,
  amount, date and card cannot be changed or removed; coding, description,
  attendees and receipt stay editable while the report is a draft or returned.
- Undo removes only charges still exactly as imported (on a draft report, no
  receipt, no edit) and lists the others as kept. A charge that its cardholder
  has classified remains with its classification history and any repayments.

Synthetic fixtures for each format are in `tests/fixtures/statements/`.

# Moving in from SAP Concur

On **Move in**, use **SAP Concur** to review configuration first, then the
accounting extract and receipt ZIP. Both use the existing owner-only
preview/import/status/resume/undo doors with `source: "concur"`. No Concur
account, credentials or network access are used. The fixtures are synthetic;
operation against an owner's real export has not been demonstrated.

Export without banking fields or full card numbers. Coaster refuses populated
SAE bank/routing fields 16–17, card-account fields 130 and 154, banking fields
291–310, and banking/account-number columns in a header export **before retaining
the input**. The error identifies the export requirement without reproducing
the value. Safe explicitly named token/last-four fields may be retained.

## Configuration translation and review

Translate the Concur user/approver, expense-type and policy exports into the
same reviewed `members`, `categories` and ordered `chains` envelope described
above, adding a `policies` array. Preserve the opaque random UUID row keys with
the export; use explicit crosswalk choices to reuse native people/categories.
New people are inactive, receive no invitation and cannot use Coaster until
the owner activates them. Existing native people retain their roles and access.

Each policy has an opaque UUID `key`, `name` and `rules`, for example:

```json
{
  "key": "<random policy UUID>",
  "name": "US company policy",
  "rules": [
    {"kind": "per-expense-limit", "category": "<category row UUID>", "limit": "70.00", "hard": false}
  ]
}
```

Rules use POLICY-001's public input fields (`kind`, `hard`, and the applicable
`category`, `limit`, `field`, `merchant` or `days`). A category refers to its
configuration row UUID or an explicitly chosen native category. Only supported
company-wide semantics are translated: a department/group scope, unknown rule,
unknown rule property or conflicting deadline is listed as an error and blocks
commit. A source policy name alone is not treated as an implemented rule.

The imported company-wide rules add to existing finance rules and the immutable
owner floor in one new policy version effective today. Original configuration
bytes are retained. Undo appends a compensating version with the previous
finance rules; it never changes an earlier version or submitted revision. If a
native policy version has been published since adoption, undo preserves it and
reports the imported policy as edited. Activated people, frozen chains and
categories referenced by claims or permanent policy history are preserved too.

## Accounting extract and expense-type mapping

Select **Standard Accounting Extract v4** explicitly for pipe-delimited SAE
input. Its `EXTRACT` header supplies the detail record count and signed journal
total, both reconciled before commit. The documented v4 column positions are
used; no layout is guessed. For a CSV report/accounting export select
**Documented headers**, with SAP's field names shown by
`CONCUR_HEADERS` in `src/coaster/imports/concur.ts`. An API caller may supply
`mapping.columns` with those normalized field keys mapped to exact header names
or one-based positions, and `mapping.delimiter` of `|`, comma or tab. Other SAE
versions require an explicit, documented mapping rather than silent detection.

Preview names employee source IDs and expense types. Explicitly map employees
to their addresses and expense types to active native categories, then preview
again. API fields are `mapping.employees: {sourceEmployeeId: email}` and
`mapping.categories: {sourceExpenseType: nativeCategoryId}`. Dates default to
`YYYY-MM-DD`; explicit `YYYYMMDD`, `MM/DD/YYYY` and `DD/MM/YYYY` are supported.
Header exports with a report status use `mapping.statuses` to choose `open`,
`submitted`, `approved`, `reimbursed` or `closed`; SAE history is processor-approved
history and is not asserted paid.

Repeated allocation/journal rows group by Report Entry ID. The approved entry
amount is counted once, all signed allocations are preserved and must sum to
that amount, and report totals sum the distinct entries. Journal IDs must be
unique; contradictory repeated entry/report fields, parent itemization rows,
bad dates, non-cent amounts and missing mappings block import. Credits and
refunds retain their negative values. Foreign currency converts under CLAIM-003 after the owner enables ECB conversion. Concur’s approved report-currency amount and signed allocations are converted; transaction currency/amount, original report amounts and raw journal values remain separately. Preview freezes the resolved rates; a rate change requires another preview.
Every report and entry remains read-only history, never a reimbursable claim;
later matching claims show the imported expense as a possible duplicate.

## Receipt ZIP and index

Supply the decrypted SAP Image Delivery ZIP with its index CSV. The index joins
`Report ID,Employee_ID,Report_Key,Entry_ID(optional)::Image ID`; multiple
`entry::image` pairs are separated by `||`. A pair with no entry stays a report
attachment. An explicit CSV with `Report ID,Entry ID,Image ID,Receipt File` is
also accepted. When an image ID differs from its filename, supply the reviewed
`mapping.imageFiles: {imageId: filename}` crosswalk; ambiguous names block.

Both stored and deflated ZIPs are accepted. Paths, member names, declared sizes
and CRCs are validated; encrypted, multi-volume, unsupported or malformed ZIPs
refuse. Indexed missing files, unindexed files, invalid receipt signatures and
unknown report/entry associations block commit. Receipt formats match native
Coaster capture: JPEG, PNG, WebP, HEIC and PDF. The extract, ZIP, index and indexed
receipt originals are retained byte for byte. Erasure links the extract and
ZIP/index to the employee through structured provenance, including originals
that contain only an upstream employee ID, so status/undo/reimport cannot
resurrect erased identity.

Limits: 2 MB extract, 4,000 journal rows, 8 MB compressed/extracted receipt ZIP,
1.5 MB per extracted receipt, 100 archive members/receipt associations and 8 MB
per HTTP request. Larger exports must be split into complete reports. Fixtures:
`tests/fixtures/concur-sae-v4.txt`, `concur-accounting.csv` and
`concur-receipts.zip` (including entry-level and report-level images).

Source references: SAP's [extract structure](https://help.sap.com/docs/CONCUR_EXPENSE/bb83754b1c5541808d50c09901e11475/188c1bc36f0910148e1d8a01eccf5155.html),
[journal fields](https://help.sap.com/docs/concur-expense/concur-expense-professional-edition-administration-guides/journal-entry-data-a64f2d9ffa1c409b855d03d412785456),
[report fields](https://help.sap.com/docs/CONCUR_EXPENSE/bb83754b1c5541808d50c09901e11475/8bd1d4553ea24fb8abfe37e327c4fde4.html)
and [Image Delivery index](https://help.sap.com/docs/SAP_CONCUR/ceeea7fe419f4997bd53f60c0e1097d5/855f4bc7d0a747499e04b57c1f4993b2.html).

## Foreign-currency history (CLAIM-003)

Enable ECB currency conversion in Settings before importing foreign amounts. Coaster downloads only the fixed public ECB history file; no source expense fields leave the installation. It selects the transaction date or latest publication before it and cross-rates via EUR, rounds half up to cents (credits away from zero), and keeps originals plus rate/date/source. The final Concur allocation takes the remainder so totals reconcile. An unavailable or unsupported rate blocks commit; a changed rate invalidates the preview. ECB reference rates are not card rates. Native expenses also allow an explicit rate entered by hand, without a network request.

## Reconciling a statement period (FEED-005)

After a statement file is imported, finance reconciles each card's period against the retained masked original.
`POST /api/coaster/statements/:file/reconcile` opens it for one card (`{"last4": "1111", "openingBalance": "600.00"}`;
an OFX file states its closing balance in `LEDGERBAL`, where a negative amount is owed, and for a CSV finance sends
`statementBalance`; the opening balance is the previous closed statement's, entered only for a card's first). The answer lists the
totals and each difference: a purchase on the statement with no card expense (`missing-charge`), a refund not yet
acknowledged (`credit`), a row that cannot be classified, and a statement that does not add up to its balance (`footing`).
`POST /api/coaster/statements/reconciliations/:id/resolve` adds a missing charge as a card expense
(`{"line": 4, "resolution": "add", "category": "<category id>"}`), explains it (`"explain"` with a `note`), or acknowledges a
credit (`"credit"` with the refunded `charge` or a `note`). `POST .../close` writes the period's double entries to the
card liability ledger once; the answer's `ledger` shows the card account equal to the statement balance. Owner and finance act;
admins, auditors, bookkeepers and card admins read (`GET /api/coaster/statements/reconciliations`). A card's charges from one file go on one draft report named for the card and
the statement period. Fixtures: `tests/fixtures/statements/reconcile-september.ofx` and `reconcile-earlier.qfx`.

## Complete Expensify export set (MOVE-001)

Import **Expensify policy JSON** on Move in, then the report-template CSV and
**Expensify receipt files**. This is a file move-in: The native Coaster importer never asks for or retains Integration Server
credentials and makes no requests to Expensify.
The report-template CSV is the output of Expensify's documented
[Integration Server export template](https://integrations.expensify.com/Integration-Server/doc/export_report_template.html).
An operator can produce it through Integration Server, download the receipt
images it names, and import those exact outputs here. Open and closed reports
remain read-only history; the separate cutover door handles payable carry-over.

Translate the exported policy's people, approvers, categories and rules into
the reviewed members/categories/chains/policies envelope documented above for
Concur. Choose `source: "expensify"`, retain opaque source UUIDs and explicitly
map existing native identities. New people are inactive, with no invitation or
access; existing people retain their roles. Rules are additive company-wide
POLICY-001 rules, never a replacement of the owner floor. Unsupported scopes or
rule properties block commit and are named in preview. Undo appends a compensating
policy version and preserves any later policy edit.

The envelope additionally accepts:

```json
{
  "tags": [{"key": "<random tag UUID>", "name": "Client: synthetic-coaster-1"}],
  "cards": [{"key": "<random card UUID>", "issuer": "Synthetic Coaster",
             "last4": "1101", "employee": "<member row UUID>"}]
}
```

Tags become choices in the native **Expensify tags** dimension. A card names an
explicit member row, never an inferred name or address, and stores only its last
four. The cardholder must be activated before statement imports can use it.
Banking fields and full card numbers in configuration are refused before retention.
Preview lists counts, mappings, policy rules and unmapped fields; no write occurs.
Commit echoes its exact crosswalk and fingerprint. Undo removes only unused,
unchanged rows; charges, native coding, frozen revisions and later edits preserve
the required configuration and are explained in the undo report. Assignment and
import actions append numbered history lines.

Add the receipt files whose names equal `receiptFilename` in the report CSV.
Every named file must be present when the receipt-file set is supplied; unused
files are named in preview and left out. The expense stores the original's name,
media type, size and SHA-256, and import status returns the exact retained bytes.
A URL in the CSV is provenance, never fetched. Limits: 2 MB / 2,000 report lines,
50 images at 1.5 MB each and 8 MB per request; configuration allows 500 entries
per kind and 20 policies. Synthetic public-door evidence is in
`tests/coaster-import-configuration.test.mjs`; no owner's actual Expensify export
or account was used.

### Optional Integration Server export command

The host operator may explicitly prepare source files using:

```sh
node scripts/expensify/export.mjs --consent --reports REPORT_IDS --policies POLICY_IDS --template report-template.ftl --output private-new-export
```

Supply `EXPENSIFY_PARTNER_USER_ID` and `EXPENSIFY_PARTNER_USER_SECRET` only through
a private process environment, never command arguments. Without `--consent` the
command shows the notice and makes no request. It sends credentials and selected
IDs only to the fixed HTTPS Integration Server endpoint, refusing redirects,
with no retry. The only jobs are report file export, download and policy get;
there is no update, mark-as-exported or email action. It requests categories,
report fields, tags, tax and employees, saving `reports.csv` and
`source-policy.json` in a new private directory. Translate the source policy to
the reviewed configuration envelope and add locally downloaded receipt images;
the command never guesses mappings or fetches receipt URLs. Authentication
errors leave no output directory and print no provider body. Native owner
review is still required before any import changes Coaster.

Conservative default pending ct (sx-coaster-c40): this optional source-preparation
command runs only on explicit host-operator consent, retains no credential and
has no scheduled execution. The native importer remains native-session owner-only.
No real Integration Server account was exercised; network-edge fixtures prove
its documented jobs. DATA-001 carries this explicit external flow.
