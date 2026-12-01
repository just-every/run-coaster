# Adapt Coaster to a business

Start with [a local checkout](README.md#run-it-locally). Work through the
installed Lobby and workspace at the `RER_READY` address. `RER_SITE` is the
separate public run site.

## Choose the workspace identity

Set `name` and `primaryColor` in [src/branding.json](src/branding.json) before
the first launch. Setup can also supply `APP_NAME` and `PRIMARY_COLOR`. Local
setup uses the file as its starting point. Use a six-digit CSS hex colour.
The installed Lobby, sign-in and workspace use the name, and the workspace
uses the colour for actions, navigation and focus. Set `newClaimHelp` for the
guidance above the new claim title, and `claimTitlePlaceholder` for the example
inside the title field. Both are optional, and setup preserves them. Restart
`rer dev` after changing installation branding. The public run site keeps the
Coaster identity.

The business name in **Settings → Business** is a separate setting used for
claim and policy records. Set the business currency before filing claims and
choose **Other IANA time zone** if the desired zone isn't in the list.
The installation archive carries these settings and expense records. When
moving to a different checkout, also carry over `src/branding.json` to retain
the installation name, accent and claim help text.

## Add the business's expense coding

- **Expenses that share a ledger code.** Add an active category in **Settings
  → Expense categories** with the desired account and tax codes. Choose it
  when adding an expense or each part of a split. Claim rows list the distinct
  category names, and the workspace search matches those names as well as
  people, claim titles and numbers. Drafts and returned claims use their
  current categories. Submitted and later claims, and the accounting export,
  use the category names captured at submission.
- **Supplementary information.** Use **Required fields** in the category
  form to ask for text on the expense, or **Settings → Accounting dimensions**
  for managed choices and category requirements. Use a native category when
  you need an expense classification carried through claim search and the
  standard accounting CSV.
- **Export.** After finance reviews a draft batch, download **Accounting CSV**
  from the batch. It writes one row per category split with `category`,
  `account_code` and `tax_code`. Custom column templates only include the
  fields selected for that template.

## Set the receipt rule

Set **Settings → Business → Receipts required above** in the business
currency. This applies to purchases strictly above that amount. Leave it
blank to require a receipt for every purchase, or choose **Always needs a
receipt** for an individual category. Lodging always needs a receipt. A
missing receipt needs an explanation at submission and acknowledgment at
approval.

Follow the [Juniper Legal example](examples/juniper-legal/) for a worked
branding, category and receipt-policy change. It keeps the sample values out
of Coaster's default configuration.
