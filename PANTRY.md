# Post company-card purchases to Pantry

In your Pantry company, open **Settings → API and webhooks** and create a
dedicated integration credential with `journals:write`, `documents:write` and
`post`. Use the Pantry company that keeps the books in your Coaster business
currency.

In Coaster, an owner, admin or finance user signs in and opens **Settings →
Pantry card purchases**. Enter the Pantry installation's origin and the
credential and confirm consent. Use HTTPS for a hosted Pantry installation.
Local Coaster development can connect to a separate loopback Pantry origin.

An owner, finance user or bookkeeper maps each Coaster category account code
used for card spend to a Pantry debit account, along with any separately coded
sales tax. Map each company card to its Pantry liability account. Coaster
shows the account options from that Pantry company when you open Settings.

On the hourly run, Coaster posts eligible final-approved purchases, including
purchases approved before connection. Each purchase debits the approved
allocations and any tax, credits the card liability for the same total, and
attaches the original receipt to the journal. Purchases with missing mappings
or a missing receipt wait in **Recent Pantry postings**. Adding the missing
mapping or the original receipt lets a later hourly run proceed. Pantry's
integration accepts original attachments up to 1.5 MB. Larger originals stay
in Coaster and the purchase is listed for review before any journal is sent.

If Pantry saves a record and the response is lost, Coaster retries the same
request under the same key. Journal and attachment progress are recorded
independently. A mapping change applies to purchases whose journal request
has yet to be reserved. Disconnect stops future requests. Coaster binds the
mappings and replay keys to the original Pantry origin and credential, so
keep that credential in private storage for reconnection or restore.

Unapproval queues an offsetting journal on the next hourly run. If Coaster
lost the first reply, it looks up the original purchase and checks its
amounts and accounts before reversing. A replacement approval waits while
the prior journal is unresolved. Review reversal failures under **Recent
Pantry postings**.

The [Pantry integration reference](https://run-pantry.com/docs/integrations)
describes the scoped journal and document endpoints.

## Installation test

Use a disposable local Pantry installation with an open September 2026 period,
two distinct expense accounts and a card liability account. Provide
`PANTRY_TEST_ORIGIN`, `PANTRY_TEST_CREDENTIAL`,
`PANTRY_TEST_MEALS_ACCOUNT`, `PANTRY_TEST_TRAVEL_ACCOUNT` and
`PANTRY_TEST_CARD_ACCOUNT` in a private environment. The account values are
Pantry account IDs. Run:

```sh
node --test tests/coaster-pantry.test.mjs
```

The installation test reads the native Pantry journal and document back after
discarding each successful write response once. It leaves a synthetic journal
and document in the disposable book. The Coaster flow test also runs with a
Pantry HTTP contract fixture when no installation is configured.

Run the RER archive journey with the Pantry HTTP fixture and the installed
Coaster dependencies:

```sh
COASTER_PANTRY_ARCHIVE=1 node --test --test-name-pattern='COA-012 Pantry' tests/coaster-pantry.test.mjs
```
