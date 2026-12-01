import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { harness } from './harness.mjs'

const filename = 'nexonia-expenses.csv'
const csv = await readFile(new URL('./fixtures/' + filename, import.meta.url), 'utf8')
const input = { source: 'nexonia', filename, csv }
const business = (h, name) => h.post('settings/business', {
  name, currency: 'USD', timezone: 'America/Chicago', receiptThreshold: '75.00', perDiem: '75.00',
})

test('Nexonia Expenses CSV previews, imports and undoes read-only company history', async t => {
  const h = await harness()
  t.after(() => h.close())
  await business(h, 'Harbour & Finch Studio')
  const employee = await h.person('sam@harbourfinch.example', { employee: true })
  await h.post('import/preview', input, employee, 403)
  await h.get('import', employee, 403)

  const review = await h.post('import/preview', input)
  assert.equal(review.summary.charges, 13)
  assert.equal(review.summary.totalMinor, 170257)
  assert.deepEqual(review.summary.credits, ['784005'])
  assert.deepEqual(review.summary.errors, [])
  assert.deepEqual(review.summary.warnings, ['Row 15: repeated Nexonia expense 784004 was skipped'])
  assert.deepEqual(await h.get('import'), { jobs: [], history: [] })

  const reviewed = { ...input, fingerprint: review.fingerprint }
  await h.post('import/commit', reviewed, employee, 403)
  await h.post('import/commit', { ...reviewed, csv: csv.replace('38.40', '48.40') }, undefined, 409)
  const imported = await h.post('import/commit', reviewed)
  assert.equal(imported.job.state, 'completed')
  const history = (await h.get('import')).history
  assert.equal(history.length, 13)
  assert.ok(history.every(row => row.kind === 'expense' && row.source === 'nexonia'))
  const byId = Object.fromEntries(history.map(row => [row.transactionId, row]))
  const lunch = byId['784001']
  assert.deepEqual(
    [lunch.employee, lunch.date, lunch.report, lunch.reportName, lunch.amountMinor, lunch.currency,
      lunch.merchant, lunch.memo, lunch.category, lunch.glCode, lunch.sourceStatus, lunch.paidBy],
    ['sam@harbourfinch.example', '2026-02-16', '99514', 'Denver, February', 3840, 'USD',
      'Café Tōrō, LLC', 'Lunch with "Field Ops", north office', 'Meals', '6300', 'Approved', 'Company'],
  )
  assert.equal(byId['784002'].merchant, '')
  assert.equal(byId['784003'].amountMinor, 120843)
  assert.equal(byId['784003'].memo, 'Client onboarding\nTwo nights, tax included')
  assert.equal(byId['784005'].amountMinor, -1275)
  assert.equal(byId['784012'].memo, '')
  assert.equal((await h.db.prepare('SELECT COUNT(*) AS count FROM c_claims').first()).count, 0)

  const job = { source: input.source, id: imported.job.id, mappingVersion: imported.mappingVersion }
  const status = await h.post('import/status', job)
  assert.equal(status.originals[0].name, filename)
  assert.equal(Buffer.from(status.originals[0].original.base64, 'base64').toString('utf8'), csv)
  const replay = await h.post('import/commit', { ...input, fingerprint: (await h.post('import/preview', input)).fingerprint })
  assert.equal(replay.job.id, job.id)
  assert.deepEqual((await h.get('import')).history, history)

  const other = await harness({ bindings: { OWNER_EMAIL: 'owner@northwind.example' } })
  t.after(() => other.close())
  await business(other, 'Northwind Fabrication')
  await other.get('import', h.owner, 401)
  await other.post('import/commit', reviewed, h.owner, 401)
  await other.post('import/status', job, undefined, 404)
  await other.post('import/undo', job, undefined, 404)
  assert.deepEqual(await other.get('import'), { jobs: [], history: [] })
  assert.deepEqual((await h.get('import')).history, history)

  assert.equal((await h.post('import/undo', job)).job.state, 'undone')
  assert.deepEqual((await h.get('import')).history, [])
})

test('Nexonia reports malformed rows and rejects sensitive columns before retaining the file', async t => {
  const h = await harness()
  t.after(() => h.close())
  await business(h, 'Harbour & Finch Studio')
  const invalid = {
    ...input,
    csv: csv.replace('02/16/2026,SAM@', '02/30/2026,SAM@')
      .replace('784002,99514,', '784002,,')
      .replace('784006,99528,02/19/2026,alex@harbourfinch.example,62', '784006,99528,02/19/2026,,62.001')
      .replace('18.30,USD,RailLink', '18.31,USD,RailLink'),
  }
  const review = await h.post('import/preview', invalid)
  assert.ok(review.summary.errors.some(error => /Row 2: Transaction Date/.test(error)))
  assert.ok(review.summary.errors.some(error => /Row 3: Expense Report - ID is empty/.test(error)))
  assert.ok(review.summary.errors.some(error => /Original Amount "62.001"/.test(error)))
  assert.ok(review.summary.errors.some(error => /User - Email Address "" is not an email address/.test(error)))
  assert.ok(review.summary.errors.some(error => /ID 784004 appears twice/.test(error)))
  await h.post('import/commit', { ...invalid, fingerprint: review.fingerprint }, undefined, 409)

  const sensitive = {
    ...input,
    csv: 'ID,Expense Report - ID,Transaction Date,User - Email Address,Original Amount,Item Currency,Card - Number\n'
      + '784001,99514,02/16/2026,sam@harbourfinch.example,38.40,USD,4111111111111111\n',
  }
  const refused = await h.post('import/preview', sensitive, undefined, 400)
  assert.match(JSON.stringify(refused), /without banking fields or full card numbers/)
  assert.doesNotMatch(JSON.stringify(refused), /4111111111111111/)
  assert.deepEqual(await h.get('import'), { jobs: [], history: [] })
})
