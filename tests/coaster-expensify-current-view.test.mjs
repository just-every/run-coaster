import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { harness } from './harness.mjs'

const filename = 'expensify-current-view.csv'
const transaction = '8193746512038475101'
const employee = 'lucia@harbourfinch.example'
const configure = (h, name, currency = 'USD') => h.post('settings/business', {
  name, currency, timezone: 'America/Chicago', perDiem: '75', receiptThreshold: '',
})

test('COA-011 imports a downloaded Expensify Current view CSV once, reviews corrections and isolates installations', async t => {
  const h = await harness()
  t.after(() => h.close())
  await configure(h, 'Harbour & Finch Studio')
  const member = await h.person(employee, { employee: true })
  const category = (await h.post('settings/categories', { name: 'Meals', accountCode: '6300', taxCode: 'NONE' })).id
  const csv = '\uFEFF' + (await readFile(`tests/fixtures/${filename}`, 'utf8')).replaceAll('\n', '\r\n')
  const mapping = { format: 'current-view', date: 'YYYY-MM-DD', currency: 'USD', employees: { 'Lucía Vega': employee } }
  const input = { source: 'expensify', csv, filename, mapping }
  const callsBeforeImport = h.outbound.length

  await h.post('import/preview', input, member, 403)
  const missingHeader = await h.post('import/preview', { ...input, csv: csv.replace('Transaction ID', 'Expense number') }, undefined, 400)
  assert.match(missingHeader.error, /missing columns: Transaction ID/)
  const unmapped = await h.post('import/preview', { ...input, mapping: { format: 'current-view' } })
  assert.deepEqual(unmapped.summary.employeeNames, ['Lucía Vega'])
  assert.ok(unmapped.summary.errors.some(error => /Row 2: Choose an employee email/.test(error)))
  assert.ok(unmapped.summary.errors.some(error => /Row 3: Amount must be a decimal in USD/.test(error)))

  const changedDuplicate = csv.replace(/46\.28 USD(?=[^\r\n]*\r\n$)/, '46.27 USD')
  assert.notEqual(changedDuplicate, csv)
  const invalid = {
    ...input,
    csv: changedDuplicate.replace('2026-10-06', '2026-02-30')
      .replace('39.90 USD', '39.90 EUR').replace('noah@harbourfinch.example,Metro Cab', ',Metro Cab'),
  }
  const rejected = await h.post('import/preview', invalid)
  assert.deepEqual(rejected.summary.errors, [
    'Row 4: Date is missing or invalid for YYYY-MM-DD',
    'Row 9: Amount must be a decimal in USD. Confirm the file currency if the amounts have no currency code.',
    'Row 15: From is blank',
    'Row 16: Transaction ID has different values from row 2',
  ])
  await h.post('import/commit', { ...invalid, fingerprint: rejected.fingerprint }, undefined, 409)
  const roundedId = await h.post('import/preview', { ...input, csv: csv.replace(transaction, '8.19375E+18') })
  assert.match(roundedId.summary.errors[0], /Row 2: Transaction ID must contain its original digits/)
  assert.deepEqual(await h.get('import'), { jobs: [], history: [] })

  const preview = await h.post('import/preview', input)
  assert.deepEqual(preview.summary.errors, [])
  assert.deepEqual(preview.summary.warnings, ['Row 16: Identical Transaction ID already included on row 2'])
  assert.equal(preview.summary.expenses, 14)
  assert.equal(preview.summary.totalMinor, 168892)
  assert.equal(preview.counts.effects, 14)
  const reviewed = { ...input, fingerprint: preview.fingerprint }
  await h.post('import/commit', { ...reviewed, csv: csv.replace('73.16 USD', '73.17 USD') }, undefined, 409)
  await h.post('import/commit', { ...reviewed, mapping: { ...mapping, employees: { 'Lucía Vega': 'other@example.com' } } }, undefined, 409)
  await h.post('import/commit', {
    ...reviewed, mapping: { ...mapping, employees: { ...mapping.employees, 'Not in this file': 'unused@example.com' } },
  }, undefined, 409)
  await h.post('import/commit', reviewed, member, 403)
  assert.deepEqual(await h.get('import'), { jobs: [], history: [] })

  const committed = await h.post('import/commit', reviewed)
  assert.equal(committed.job.state, 'completed')
  const job = { source: 'expensify', id: committed.job.id, mappingVersion: committed.mappingVersion }
  const { history } = await h.get('import')
  assert.deepEqual(history.map(row => row.amountMinor), [4628, 124550, 18900, 1125, 840, 7316, -1742, 3990, 1200, 2450, 575, 3200, 0, 1860])
  assert.deepEqual(history[0], {
    kind: 'expense', id: `expensify:expense:${transaction}`, source: 'expensify', format: 'current-view',
    transactionId: transaction, label: `Expensify expense ${transaction}`, employee, date: '2026-10-05',
    merchant: 'Café "Étoile", Montréal', amountMinor: 4628, currency: 'USD', report: '6028417395810623148',
    sourceStatus: 'Approved', category: 'Meals', glCode: '6300', tag: 'Sales:North',
    comment: 'Lunch with Élise, finance lead', receiptReference: 'https://www.expensify.com/receipts/synthetic-101.jpg',
  })
  assert.equal(history[5].employee, 'noah@harbourfinch.example')
  assert.equal(history[9].comment, 'Supplier dinner\r\nTwo attendees')
  assert.equal(history[13].category, '')
  assert.deepEqual((await h.get('state')).claims, [])
  const cutover = (await h.get('import/cutover')).imports.find(i => i.id === job.id)
  assert.deepEqual(
    cutover.records.filter(row => row.disposition === 'open-history').map(row => row.sourceStatus),
    ['Approved', 'Approved', 'Approved', 'Approved', 'Approved', 'Open', 'Open'],
  )
  assert.equal(cutover.records.find(row => row.sourceStatus === 'Paid').disposition, 'history-only')
  const status = await h.post('import/status', job)
  assert.deepEqual(Buffer.from(status.originals.find(o => o.name === filename).original.base64, 'base64'), Buffer.from(csv))
  assert.equal(h.outbound.length, callsBeforeImport)

  const replay = await h.post('import/commit', reviewed)
  assert.equal(replay.job.id, job.id)
  assert.deepEqual((await h.get('import')).history, history)
  const revised = { ...input, csv: csv.replace('73.16 USD', '73.17 USD') }
  const overlap = await h.post('import/preview', revised)
  assert.match(overlap.summary.errors[0], /Row 7: Transaction ID .* was already imported with different data/)
  await h.post('import/commit', { ...revised, fingerprint: overlap.fingerprint }, undefined, 409)
  assert.equal((await h.get('import')).jobs.length, 1)
  const template = {
    ...input, filename: 'report-template.csv', mapping: { date: 'YYYY-MM-DD', statuses: { Approved: 'approved' } },
    csv: 'reportID,reportName,accountEmail,status,transactionID,created,merchant,amount,currency\n'
      + `6028417395810623148,Lunch,${employee},Approved,${transaction},2026-10-05,Café Étoile,46.28,USD\n`,
  }
  const templateOverlap = await h.post('import/preview', template)
  assert.match(templateOverlap.summary.errors[0], /Row 2: Transaction ID .* from a different export format/)
  await h.post('import/commit', { ...template, fingerprint: templateOverlap.fingerprint }, undefined, 409)
  assert.equal((await h.get('import')).jobs.length, 1)
  const subset = { ...input, csv: csv.split('\r\n').slice(0, 2).join('\r\n'), filename: 'expense-subset.csv' }
  const subsetPreview = await h.post('import/preview', subset)
  assert.deepEqual(subsetPreview.summary.errors, [])
  assert.match(subsetPreview.summary.warnings[0], /already in history and will be kept once/)
  const subsetImport = await h.post('import/commit', { ...subset, fingerprint: subsetPreview.fingerprint })
  assert.equal(subsetImport.job.state, 'completed')
  assert.deepEqual((await h.get('import')).history, history)
  await h.post('import/undo', { ...job, id: subsetImport.job.id })
  assert.deepEqual((await h.get('import')).history, history)

  let claim = await h.post('claims', { title: 'Montréal expenses' }, member)
  claim = await h.post(`claims/${claim.id}/items`, {
    version: claim.version, kind: 'receipt', date: history[0].date, merchant: history[0].merchant, amount: '46.28', category,
  }, member)
  const reclaim = await h.get(`claims/${claim.id}`, member)
  assert.ok(reclaim.exceptions.some(exception => exception.code === 'possible-duplicate' && exception.message.includes(transaction)))

  const other = await harness({ bindings: { OWNER_EMAIL: 'owner@bramble.example' } })
  t.after(() => other.close())
  await configure(other, 'Bramble Studio', 'CAD')
  await other.get('import', h.owner, 401)
  await other.post('import/status', job, undefined, 404)
  assert.deepEqual(await other.get('import'), { jobs: [], history: [] })
  const otherInput = {
    source: 'expensify', filename, mapping: { format: 'current-view', date: 'MM/DD/YYYY', currency: 'CAD' },
    csv: `Transaction ID,Date,From,Merchant,Amount\n${transaction},10/5/2026,alix@bramble.example,Bramble Cafe,CA$10.00\n`,
  }
  const otherPreview = await other.post('import/preview', otherInput)
  const otherCommit = await other.post('import/commit', { ...otherInput, fingerprint: otherPreview.fingerprint })
  assert.equal(otherCommit.job.state, 'completed')
  const otherHistory = (await other.get('import')).history
  assert.deepEqual(otherHistory.map(row => [row.employee, row.date, row.merchant, row.currency, row.amountMinor]),
    [['alix@bramble.example', '2026-10-05', 'Bramble Cafe', 'CAD', 1000]])
  assert.deepEqual((await h.get('import')).history, history)

  assert.equal((await h.post('import/undo', job)).job.state, 'undone')
  assert.deepEqual((await h.get('import')).history, [])
  const templatePreview = await h.post('import/preview', template)
  const templateCommit = await h.post('import/commit', { ...template, fingerprint: templatePreview.fingerprint })
  const reverseOverlap = await h.post('import/preview', input)
  assert.match(reverseOverlap.summary.errors[0], /Row 2: Transaction ID .* from a different export format/)
  await h.post('import/commit', { ...input, fingerprint: reverseOverlap.fingerprint }, undefined, 409)
  await h.post('import/undo', { ...job, id: templateCommit.job.id, mappingVersion: templateCommit.mappingVersion })
  const importedAgain = await h.post('import/commit', reviewed)
  assert.notEqual(importedAgain.job.id, job.id)
  assert.deepEqual((await h.get('import')).history, history)
  assert.deepEqual((await other.get('import')).history, otherHistory)
})

test('Current view preserves unmapped columns in the original, refuses banking fields and erases a mapped identity', async t => {
  const h = await harness()
  t.after(() => h.close())
  await configure(h, 'Harbour & Finch Studio')
  const member = { email: employee, name: 'Lucía Vega', employee: true }
  await h.post('settings/members', member)
  const alias = 'L. Vega (Expense account)'
  const header = 'Transaction ID,Date,From,Merchant,Amount,Reimbursable'
  const row = `${transaction},2026-10-05,${alias},Metro Cab,18.60 USD,Yes`
  const input = { filename, csv: `${header}\n${row}\n`, mapping: { format: 'current-view', employees: { [alias]: employee } } }
  const sensitive = { ...input, csv: `${header},Bank Account\n${row},123456\n` }
  const refused = await h.post('import/preview', sensitive, undefined, 400)
  assert.match(refused.error, /banking or full card-account fields/)
  assert.deepEqual(await h.get('import'), { jobs: [], history: [] })
  const preview = await h.post('import/preview', input)
  assert.deepEqual(preview.summary.warnings, ['Columns kept in the original file but not mapped: Reimbursable'])
  const reviewed = { ...input, fingerprint: preview.fingerprint }
  const committed = await h.post('import/commit', reviewed)
  const job = { id: committed.job.id, mappingVersion: committed.mappingVersion }
  const original = async () => (await h.post('import/status', job)).originals[0].original
  assert.equal(Buffer.from((await original()).base64, 'base64').toString(), input.csv)
  await h.post('settings/members', { ...member, active: false })
  await h.post('settings/members/erase', { email: employee })
  assert.equal((await original()).reason, 'unavailable-after-erasure')
  const [kept] = (await h.get('import')).history
  assert.equal(kept.employee, undefined)
  assert.deepEqual([kept.merchant, kept.amountMinor], ['Metro Cab', 1860])
})

test('A large Current view import can resume both application and undo', async t => {
  const h = await harness()
  t.after(() => h.close())
  await configure(h, 'Harbour & Finch Studio')
  const size = 225
  const rows = Array.from({ length: size }, (_, index) =>
    `${8200000000000000000n + BigInt(index)},2026-10-05,${employee},Metro Cab,18.60 USD`)
  const input = {
    filename,
    csv: ['Transaction ID,Date,From,Merchant,Amount', ...rows].join('\n'),
    mapping: { format: 'current-view' },
  }
  const { fingerprint, mappingVersion } = await h.post('import/preview', input)
  let { job } = await h.post('import/commit', { ...input, fingerprint })
  const selector = { id: job.id, mappingVersion }
  assert.equal(job.state, 'applying')
  for (let attempt = 0; attempt < 10 && job.state === 'applying'; attempt++) {
    job = (await h.post('import/resume', selector)).job
  }
  assert.equal(job.state, 'completed')
  assert.equal((await h.get('import')).history.length, size)

  job = (await h.post('import/undo', selector)).job
  assert.equal(job.state, 'undoing')
  for (let attempt = 0; attempt < 10 && job.state === 'undoing'; attempt++) {
    job = (await h.post('import/undo', selector)).job
  }
  assert.equal(job.state, 'undone')
  assert.deepEqual((await h.get('import')).history, [])
})
