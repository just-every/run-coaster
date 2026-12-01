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

  const category = await h.post('settings/categories', { name: 'Meals', accountCode: '6300', taxCode: 'NONE' })
  const claim = await h.post('claims', { title: 'Claiming the imported lunch again' }, employee)
  await h.post(`claims/${claim.id}/items`, {
    version: claim.version, kind: 'receipt', date: lunch.date, merchant: lunch.merchant,
    amount: '38.40', allocations: [{ category: category.id }],
  }, employee)
  const reclaim = await h.get(`claims/${claim.id}`, employee)
  assert.ok(reclaim.exceptions.some(e => e.code === 'possible-duplicate' && e.message.includes('Nexonia expense 784001')))

  const job = { source: input.source, id: imported.job.id, mappingVersion: imported.mappingVersion }
  const status = await h.post('import/status', job)
  assert.equal(status.originals[0].name, filename)
  assert.equal(status.originals[0].original.status, 'retained')
  assert.equal(Buffer.from(status.originals[0].original.base64, 'base64').toString('utf8'), csv)
  const download = `import/nexonia/${job.id}/original.csv`
  const downloaded = await h.mf.dispatchFetch(h.origin + '/api/coaster/' + download, { headers: { cookie: h.owner } })
  assert.equal(downloaded.status, 200)
  assert.match(downloaded.headers.get('content-disposition'), /attachment; filename="nexonia-expenses.csv"/)
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), Buffer.from(csv))
  await h.get(download, employee, 403)
  const replay = await h.post('import/commit', { ...input, fingerprint: (await h.post('import/preview', input)).fingerprint })
  assert.equal(replay.job.id, job.id)
  assert.equal(replay.summary.alreadyImported, 13)
  assert.deepEqual((await h.get('import')).history, history)

  const other = await harness({ bindings: { OWNER_EMAIL: 'owner@northwind.example' } })
  t.after(() => other.close())
  await business(other, 'Northwind Fabrication')
  await other.get('import', h.owner, 401)
  await other.post('import/commit', reviewed, h.owner, 401)
  await other.post('import/status', job, undefined, 404)
  await other.post('import/undo', job, undefined, 404)
  await other.get(download, undefined, 404)
  assert.deepEqual(await other.get('import'), { jobs: [], history: [] })
  assert.deepEqual((await h.get('import')).history, history)

  assert.equal((await h.post('import/undo', job)).job.state, 'undone')
  assert.deepEqual((await h.get('import')).history, [])
  const again = await h.post('import/commit', { ...input, fingerprint: (await h.post('import/preview', input)).fingerprint })
  assert.notEqual(again.job.id, job.id)
  assert.deepEqual((await h.get('import')).history, history)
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
      .replace('02/20/2026,alex@harbourfinch.example,109.59', '02/20/2026junk,alex@harbourfinch.example,109.59')
      .replace('18.30,USD,RailLink', '18.31,USD,RailLink'),
  }
  const review = await h.post('import/preview', invalid)
  assert.ok(review.summary.errors.some(error => /Row 2: Transaction Date/.test(error)))
  assert.ok(review.summary.errors.some(error => /Row 3: Expense Report - ID is empty/.test(error)))
  assert.ok(review.summary.errors.some(error => /Original Amount "62.001"/.test(error)))
  assert.ok(review.summary.errors.some(error => /02\/20\/2026junk.*not a MM\/DD\/YYYY date/.test(error)))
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
  for (const upload of [
    { ...input, csv: csv.replace('Airport shuttle', '4111-1111-1111-1111') },
    { ...input, filename: '4111111111111111.csv' },
  ]) {
    const unsafe = await h.post('import/preview', upload, undefined, 400)
    assert.match(JSON.stringify(unsafe), /contains a full card number/)
    assert.doesNotMatch(JSON.stringify(unsafe), /4111/)
  }
  assert.deepEqual(await h.get('import'), { jobs: [], history: [] })
})

test('Nexonia reuses identical rows across overlapping report ranges and blocks changed rows in preview', async t => {
  const h = await harness()
  t.after(() => h.close())
  await business(h, 'Harbour & Finch Studio')
  const header = 'ID,Expense Report - ID,Transaction Date,User - Email Address,Original Amount,Item Currency,Customer - Name'
  const old = '784001,99514,2/6/2026,sam@harbourfinch.example,38.40,USD,North Pier'
  const next = '784014,99544,2/7/2026,sam@harbourfinch.example,-12.50,EUR,South Pier'
  const exportOf = (filename, ...rows) => ({ source: 'nexonia', filename, csv: [header, ...rows, ''].join('\r\n') })
  const first = exportOf('first.csv', old)
  const p = await h.post('import/preview', first)
  assert.deepEqual(p.summary.warnings, ['Columns kept in the original file but not mapped: Customer - Name'])
  const original = await h.post('import/commit', { ...first, fingerprint: p.fingerprint })
  assert.equal((await h.get('import')).history[0].date, '2026-02-06')

  const overlap = exportOf('overlap.csv', old, next.replace('EUR', 'USD'))
  const review = await h.post('import/preview', overlap)
  assert.equal(review.summary.alreadyImported, 1)
  assert.deepEqual(review.summary.errors, [])
  const changed = exportOf('changed.csv', next.replace('EUR', 'USD'), old.replace('38.40', '48.40'))
  const conflict = await h.post('import/preview', changed)
  assert.match(conflict.summary.errors[0], /Row 3: Nexonia expense 784001 differs/)
  await h.post('import/commit', { ...changed, fingerprint: conflict.fingerprint }, undefined, 409)
  assert.equal((await h.get('import')).jobs.length, 1)
  const extended = await h.post('import/commit', { ...overlap, fingerprint: review.fingerprint })
  assert.equal(extended.job.state, 'completed')
  assert.deepEqual((await h.get('import')).history.map(row => row.transactionId), ['784001', '784014'])
  const jobInput = result => ({ source: 'nexonia', id: result.job.id, mappingVersion: result.mappingVersion })
  await h.post('import/undo', jobInput(extended))
  assert.deepEqual((await h.get('import')).history.map(row => row.transactionId), ['784001'])
  await h.post('import/undo', jobInput(original))
  assert.deepEqual((await h.get('import')).history, [])
})

test('Nexonia preserves original foreign money and withdraws erased source custody', async t => {
  const rates = '<Cube><Cube time="2026-02-16"><Cube currency="USD" rate="1.25"/></Cube></Cube>'
  const h = await harness({ fxRates: rates })
  t.after(() => h.close())
  await business(h, 'Harbour & Finch Studio')
  const email = 'sam@harbourfinch.example'
  await h.person(email, { employee: true })
  const foreign = {
    ...input,
    csv: csv.replace('38.40,USD', '38.40,EUR'),
  }
  assert.match((await h.post('import/preview', foreign)).summary.errors[0], /enable ECB currency conversion/)
  await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/Chicago', fxEnabled: true })
  const review = await h.post('import/preview', foreign)
  assert.deepEqual(review.summary.errors, [])
  const result = await h.post('import/commit', { ...foreign, fingerprint: review.fingerprint })
  const job = { source: 'nexonia', id: result.job.id, mappingVersion: result.mappingVersion }
  const lunch = (await h.get('import')).history.find(row => row.transactionId === '784001')
  assert.deepEqual([lunch.original_minor, lunch.original_currency, lunch.amountMinor, lunch.fx_rate, lunch.fx_date],
    [3840, 'EUR', 4800, '1.25', '2026-02-16'])

  await h.post('settings/members', { email, name: 'sam', employee: true, active: false })
  await h.post('settings/members/erase', { email })
  const erased = (await h.get('import')).history.find(row => row.transactionId === '784001')
  assert.deepEqual([erased.employee, erased.amountMinor], [undefined, 4800])
  const stored = await h.db.prepare('SELECT plan_json FROM ik_jobs WHERE id=?').bind(job.id).first('plan_json')
  assert.ok(!stored.toLowerCase().includes(email), 'the raw uppercase email is removed from the retained job')
  assert.equal((await h.post('import/status', job)).originals[0].original.status, 'unavailable')
  await h.get(`import/nexonia/${job.id}/original.csv`, undefined, 404)
  await h.post('import/preview', foreign, undefined, 409)
  await h.post('import/commit', { ...foreign, fingerprint: review.fingerprint }, undefined, 409)
})
