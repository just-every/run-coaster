import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { harness } from './harness.mjs'

const fixture = new URL('./fixtures/sage-business-expenses.csv', import.meta.url)
const expenseId = 'E/2026/11/T/31'
const input = csv => ({ source: 'sage', csv, filename: 'sage-business-expenses.csv', mapping: { date: 'MM/DD/YYYY' } })
const setup = (h, name) => h.post('settings/business', { name, currency: 'USD', timezone: 'America/Chicago' })
const columns = 'Expense ID,Date of Spend,Employee Email,Merchant,Amount,Currency'
const spend = `${expenseId},11/02/2026,INES@harbourfinch.example,North Pier Café,42.08,USD`
const statusOf = ({ job, mappingVersion }) => ({ source: 'sage', id: job.id, mappingVersion })
const upload = async (h, data) => h.post('import/commit', { ...data, fingerprint: (await h.post('import/preview', data)).fingerprint })

test('Sage Business Expenses CSV previews row errors, imports reviewed history once and can be undone', async t => {
  const h = await harness()
  t.after(() => h.close())
  await setup(h, 'Harbour & Finch Studio')
  const source = await readFile(fixture, 'utf8')
  const duplicateStart = source.lastIndexOf(`\n${expenseId},`) + 1
  const csv = '\uFEFF' + source.slice(0, duplicateStart).replaceAll('\n', '\r\n')

  const bad = await h.post('import/preview', input(source))
  assert.deepEqual(bad.summary.errors.map(error => error.split(':')[0]), ['Row 14', 'Row 15', 'Row 15'])
  assert.match(bad.summary.errors[0], /Expense ID .* appears twice/)
  assert.match(bad.summary.errors[1], /02\/30\/2026.*is not a MM\/DD\/YYYY date/)
  assert.match(bad.summary.errors[2], /Employee Email.*is not an email address/)
  await h.post('import/commit', { ...input(source), fingerprint: bad.fingerprint }, undefined, 409)
  await h.post('import/preview', input('Expense ID,Date of Spend\nex1,11/02/2026'), undefined, 400)

  const reviewed = await h.post('import/preview', input(csv))
  assert.equal(reviewed.summary.charges, 12)
  assert.equal(reviewed.summary.totalMinor, 69535)
  assert.deepEqual(reviewed.summary.errors, [])
  assert.deepEqual(reviewed.summary.credits, ['E/2026/11/T/38'])
  assert.deepEqual(await h.get('import'), { jobs: [], history: [] })
  const commit = { ...input(csv), fingerprint: reviewed.fingerprint }
  await h.post('import/commit', { ...commit, csv: csv.replace('42.08', '43.08') }, undefined, 409)
  const imported = await h.post('import/commit', commit)
  assert.equal(imported.job.state, 'completed')

  const { history } = await h.get('import')
  assert.equal(history.length, 12)
  const row = id => history.find(expense => expense.transactionId === id)
  const first = row(expenseId)
  assert.deepEqual(
    [first.kind, first.source, first.employee, first.date, first.merchant, first.amountMinor, first.currency, first.memo, first.category, first.report, first.status],
    ['expense', 'sage', 'ines@harbourfinch.example', '2026-11-02', 'Café "Le Nord", Terminal 2', 4208, 'USD', 'Breakfast, airport meeting', 'Meals', 'C/2026/11/R/4', 'PAID'],
  )
  assert.equal(row('E/2026/11/T/32').memo, '')
  assert.equal(row('E/2026/11/T/33').merchant, '')
  assert.equal(row('E/2026/11/T/34').merchant, '長崎茶房')
  assert.equal(row('E/2026/11/T/35').memo, 'Room for conference\r\nSecond night on a separate folio')
  assert.equal(row('E/2026/11/T/38').amountMinor, -2900)
  assert.equal((await h.db.prepare('SELECT count(*) AS n FROM c_claims').first()).n, 0)

  const statusInput = { source: 'sage', id: imported.job.id, mappingVersion: imported.mappingVersion }
  const status = await h.post('import/status', statusInput)
  assert.equal(status.originals[0].name, 'sage-business-expenses.csv')
  assert.equal(Buffer.from(status.originals[0].original.base64, 'base64').toString('utf8'), csv)
  assert.equal((await h.post('import/commit', commit)).job.id, imported.job.id)
  assert.deepEqual((await h.get('import')).history, history)
  assert.equal((await h.post('import/undo', statusInput)).job.state, 'undone')
  assert.deepEqual((await h.get('import')).history, [])
})

test('Sage previews overlapping, changed and unmapped expense data before retaining a new export', async t => {
  const h = await harness()
  t.after(() => h.close())
  await setup(h, 'Harbour & Finch Studio')
  const original = input(`${columns},Project\n${spend},Site visit\n`)
  const first = await upload(h, original)
  const another = 'second-expense,11/08/2026,ines@harbourfinch.example,Second store,0.00,USD,Operations'
  const later = { ...original, filename: 'later.csv', csv: `${original.csv}${another}\n` }
  const changed = { ...later, csv: later.csv.replace('Site visit', 'Client meeting') }
  const conflict = await h.post('import/preview', changed)
  assert.match(conflict.summary.errors[0], /Row 2: This Expense ID was imported with different data/)
  await h.post('import/commit', { ...changed, fingerprint: conflict.fingerprint }, undefined, 409)
  assert.equal((await h.get('import')).jobs.length, 1)

  const preview = await h.post('import/preview', later)
  assert.equal(preview.summary.repeats, 1)
  assert.deepEqual(preview.summary.warnings, ['Columns kept in the original file but not mapped: Project'])
  assert.deepEqual(preview.summary.errors, [])
  const laterImport = await h.post('import/commit', { ...later, fingerprint: preview.fingerprint })
  assert.equal(laterImport.job.state, 'completed')
  assert.deepEqual((await h.get('import')).history.map(r => [r.transactionId, r.amountMinor]), [[expenseId, 4208], ['second-expense', 0]])
  const { originals } = await h.post('import/status', statusOf(laterImport))
  assert.equal(Buffer.from(originals[0].original.base64, 'base64').toString(), later.csv)
  await h.post('import/undo', statusOf(laterImport))
  assert.deepEqual((await h.get('import')).history.map(r => r.transactionId), [expenseId])
  await h.post('import/undo', statusOf(first))
  await h.post('import/commit', { ...changed, fingerprint: conflict.fingerprint }, undefined, 409)
})

test('Sage refuses banking columns and cannot reintroduce an erased expense', async t => {
  const h = await harness()
  t.after(() => h.close())
  await setup(h, 'Harbour & Finch Studio')
  const member = { email: 'ines@harbourfinch.example', name: 'Ines Finch', employee: true }
  await h.post('settings/members', member)
  const bank = input(`${columns},Bank Account Number\n${spend},synthetic-account\n`)
  const refused = await h.post('import/preview', bank, undefined, 400)
  assert.match(refused.error, /Export without banking fields or full card numbers/)
  assert.doesNotMatch(refused.error, /synthetic-account/)
  assert.deepEqual(await h.get('import'), { jobs: [], history: [] })

  const data = input(`${columns}\n${spend}\n`)
  const imported = await upload(h, data)
  await h.post('settings/members', { ...member, active: false })
  await h.post('settings/members/erase', { email: member.email })
  const status = await h.post('import/status', statusOf(imported))
  assert.equal(status.originals[0].original.reason, 'unavailable-after-erasure')
  const { history } = await h.get('import')
  assert.deepEqual(history.map(r => [r.employee, r.amountMinor, r.merchant]), [[undefined, 4208, 'North Pier Café']])
  assert.match((await h.post('import/preview', data, undefined, 409)).error, /contains erased records/)
})

test('A 201-row Sage export can resume import and undo across requests', async t => {
  const h = await harness()
  t.after(() => h.close())
  await setup(h, 'Harbour & Finch Studio')
  const rows = Array.from({ length: 201 }, (_, i) => spend.replace(expenseId, `expense-${i + 1}`))
  const started = await upload(h, input(`${columns}\n${rows.join('\n')}\n`))
  const status = statusOf(started)
  let { job } = started
  assert.equal(job.state, 'applying')
  for (let attempt = 0; attempt < 8 && job.state === 'applying'; attempt++) job = (await h.post('import/resume', status)).job
  assert.equal(job.state, 'completed')
  assert.equal((await h.get('import')).history.length, rows.length)
  job = (await h.post('import/undo', status)).job
  assert.equal(job.state, 'undoing')
  for (let attempt = 0; attempt < 8 && job.state === 'undoing'; attempt++) job = (await h.post('import/undo', status)).job
  assert.equal(job.state, 'undone')
  assert.deepEqual((await h.get('import')).history, [])
})

test('Sage history and job authority stay within the signed-in Coaster installation', async t => {
  const first = await harness()
  t.after(() => first.close())
  const second = await harness({ bindings: { OWNER_EMAIL: 'owner@balsam.example' } })
  t.after(() => second.close())
  await setup(first, 'Harbour & Finch Studio')
  await setup(second, 'Balsam Works')
  const employee = await first.person('ines@harbourfinch.example', { employee: true })
  const firstRow = input(`${columns}\n${spend}\n`)
  const secondRow = input(`${columns}\n${expenseId},11/02/2026,employee@balsam.example,Petal Supply,19.30,USD\n`)
  const firstPreview = await first.post('import/preview', firstRow)
  await first.post('import/preview', firstRow, employee, 403)
  await first.post('import/commit', { ...firstRow, fingerprint: firstPreview.fingerprint }, employee, 403)
  const imported = await first.post('import/commit', { ...firstRow, fingerprint: firstPreview.fingerprint })
  const foreignJob = { source: 'sage', id: imported.job.id, mappingVersion: imported.mappingVersion }

  await first.get('import', employee, 403)
  await second.get('import', first.owner, 401)
  await second.post('import/status', foreignJob, undefined, 404)
  await second.post('import/undo', foreignJob, undefined, 404)
  assert.deepEqual(await second.get('import'), { jobs: [], history: [] })
  const secondPreview = await second.post('import/preview', secondRow)
  await second.post('import/commit', { ...secondRow, fingerprint: secondPreview.fingerprint })
  assert.deepEqual((await second.get('import')).history.map(row => row.employee), ['employee@balsam.example'])
  assert.deepEqual((await first.get('import')).history.map(row => row.employee), ['ines@harbourfinch.example'])
})
