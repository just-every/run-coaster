import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { harness } from './harness.mjs'

const filename = 'expensify-current-view.csv'
const transaction = '8193746512038475101'
const employee = 'lucia@harbourfinch.example'
const configure = (h, name) => h.post('settings/business', {
  name, currency: 'USD', timezone: 'America/Chicago', perDiem: '75', receiptThreshold: '',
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

  let claim = await h.post('claims', { title: 'Montréal expenses' }, member)
  claim = await h.post(`claims/${claim.id}/items`, {
    version: claim.version, kind: 'receipt', date: history[0].date, merchant: history[0].merchant, amount: '46.28', category,
  }, member)
  const reclaim = await h.get(`claims/${claim.id}`, member)
  assert.ok(reclaim.exceptions.some(exception => exception.code === 'possible-duplicate' && exception.message.includes(transaction)))

  const other = await harness({ bindings: { OWNER_EMAIL: 'owner@bramble.example' } })
  t.after(() => other.close())
  await configure(other, 'Bramble Studio')
  await other.get('import', h.owner, 401)
  await other.post('import/status', job, undefined, 404)
  assert.deepEqual(await other.get('import'), { jobs: [], history: [] })
  const otherInput = {
    source: 'expensify', filename, mapping: { format: 'current-view', date: 'MM/DD/YYYY' },
    csv: `Transaction ID,Date,From,Merchant,Amount\n${transaction},10/5/2026,alix@bramble.example,Bramble Cafe,10.00 USD\n`,
  }
  const otherPreview = await other.post('import/preview', otherInput)
  const otherCommit = await other.post('import/commit', { ...otherInput, fingerprint: otherPreview.fingerprint })
  assert.equal(otherCommit.job.state, 'completed')
  const otherHistory = (await other.get('import')).history
  assert.deepEqual(otherHistory.map(row => [row.employee, row.date, row.merchant]), [['alix@bramble.example', '2026-10-05', 'Bramble Cafe']])
  assert.deepEqual((await h.get('import')).history, history)

  assert.equal((await h.post('import/undo', job)).job.state, 'undone')
  assert.deepEqual((await h.get('import')).history, [])
  const importedAgain = await h.post('import/commit', reviewed)
  assert.notEqual(importedAgain.job.id, job.id)
  assert.deepEqual((await h.get('import')).history, history)
  assert.deepEqual((await other.get('import')).history, otherHistory)
})
