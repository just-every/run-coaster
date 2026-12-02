import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseCsv } from '../src/coaster/imports/csv-parser.mjs'
import { test } from 'node:test'
import { moveExpensify } from '../scripts/expensify/move-in.mjs'
import { harness } from './harness.mjs'

const fixture = 'tests/fixtures/expensify-aster'
const policy = fixture + '/source-policy.json', reports = fixture + '/reports.csv'
const receiptPaths = ['bistro.png', 'hotel.png', 'uber.png'].map(name => 'tests/fixtures/receipts/' + name)
const mapping = { policyId: 'A57E000000000014', taxCode: 'NONE', activeRoster: true }
const counts = (input, carried) => ({ input, carried, notCarried: input - carried })
const byReport = id => 'R00AST' + id.toString().padStart(6, '0')
const byTransaction = (i, j) => String(18446744073005000000n + BigInt(i * 10 + j))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

test('MOVE-001 documented Expensify export files reconcile, admit active people without invitations and replay without writes', async t => {
  const h = await harness({ bindings: { OWNER_EMAIL: 'owner@example.com' } })
  t.after(() => h.close())
  await h.post('settings/business', { name: 'Aster Fieldworks', currency: 'USD', timezone: 'America/Toronto' })
  const input = { policy, reports, policyId: mapping.policyId, taxCode: mapping.taxCode, receipts: receiptPaths }
  const policyExport = await readFile(policy, 'utf8'), csv = await readFile(reports, 'utf8')
  const workspace = JSON.parse(policyExport).policyInfo[mapping.policyId]
  const source = parseCsv(csv)
  const post = (op, body) => h.post('import/' + op, body)
  const snapshot = async () => {
    const tables = ['c_members', 'oa_operators', 'c_categories', 'c_coding_values', 'c_history', 'ik_jobs', 'ik_originals', 'c_claims', 'c_batches', 'c_events', 'oa_tokens']
    return await h.db.batch(tables.map(table => h.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`))).then(rows => rows.map(r => r.results[0].count))
  }

  const clean = await snapshot()
  const dryRun = await moveExpensify(post, input)
  assert.deepEqual(await snapshot(), clean)
  const expectedRoster = { members: counts(workspace.employees.length, 72), approvers: counts(71, 71),
    categories: counts(workspace.categories.length, 6), tags: counts(workspace.tags.length, 3),
    reportFields: counts(1, 0), taxRates: counts(1, 0), metadata: counts(2, 0) }
  const expectedHistory = { reports: counts(new Set(source.rows.map(row => row.reportID)).size, 48),
    expenses: counts(source.rows.length, 240), receiptReferences: counts(4, 2), receiptFiles: counts(3, 2) }
  assert.deepEqual(dryRun.policy.counts, expectedRoster)
  assert.deepEqual(dryRun.history.counts, expectedHistory)
  assert.deepEqual(dryRun.history.diagnostics.map(d => d.code).sort(), ['DUPLICATE_TRANSACTION', 'MISSING_RECEIPT', 'MISSING_RECEIPT', 'UNUSED_RECEIPT'])
  assert.equal(dryRun.policy.notCarried.length, 5)
  assert.ok(dryRun.policy.fieldNotes.some(row => row.reason.includes('employeeID')))
  assert.ok(dryRun.policy.fieldNotes.some(row => row.reason.includes('areCommentsRequired')))
  assert.ok(dryRun.policy.fieldNotes.some(row => row.reason.includes('display name')))

  const roster = { source: 'expensify', policyExport, mapping }
  await h.post('import/commit', { ...roster, fingerprint: 'changed' }, h.owner, 409)
  await h.post('import/preview', { ...roster, mapping: { ...mapping, activeRoster: false } }, h.owner, 400)
  const altered = { source: 'expensify', csv: csv.replace('24.50', '29.50'), mapping: { format: 'integration-server', date: 'YYYY-MM-DD' } }
  assert.ok((await h.post('import/preview', altered)).summary.diagnostics.some(x => x.code === 'REPORT_TOTAL'))
  assert.deepEqual(await snapshot(), clean)

  const progress = []
  const result = await moveExpensify(post, { ...input, apply: true }, stage => progress.push(stage))
  assert.ok(result.applied)
  assert.equal(result.job.total, 288)
  assert.equal(result.job.checkpoint, 288)
  assert.ok(progress.some(s => s.stage === 'resume reports'))
  assert.deepEqual(result.policy.counts, expectedRoster)
  assert.deepEqual(result.history.counts, expectedHistory)
  assert.deepEqual(h.messages, [])
  assert.deepEqual(h.outbound, [])
  const imported = await h.get('import')
  const history = imported.history.filter(row => row.source === 'expensify')
  assert.equal(history.filter(x => x.kind === 'report').length, 48)
  assert.equal(history.filter(x => x.kind === 'expense').length, 240)
  assert.equal(history.filter(x => x.kind === 'expense' && x.receipt.sha256).length, 2)
  const state = await h.get('state')
  assert.equal(state.members.filter(m => m.active === 1).length, 72)
  assert.equal(state.members.filter(m => m.approver_email).length, 71)
  assert.equal(state.members.find(m => m.email === 'marta.kovac@example.com').is_admin, 1)
  assert.equal(state.categories.find(c => c.name === 'Legacy courier').active, 0)
  assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM oa_operators WHERE status='active'").first()).n, 72)
  assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM c_coding_values WHERE dimension_id='expensify:tags'").first()).n, 3)
  assert.equal((await h.db.prepare("SELECT active FROM c_coding_values WHERE name='Legacy Pilot'").first()).active, 0)
  assert.equal(state.claims.length, 0)
  assert.equal(state.batches.length, 0)

  // Five records sampled across five reports retain the source values.
  for (const [i, j] of [[0, 0], [1, 0], [2, 4], [3, 2], [4, 1]]) {
    const row = source.rows.find(r => r.transactionID === byTransaction(i, j))
    const expense = history.find(e => e.transactionId === row.transactionID)
    const report = history.find(r => r.reportId === byReport(i + 1))
    const { kind, id, ...actual } = expense
    const file = ['bistro.png', 'hotel.png'].includes(row.receiptFilename) ? await readFile('tests/fixtures/receipts/' + row.receiptFilename) : null
    assert.deepEqual(actual, {
      source: 'expensify', transactionId: row.transactionID, report: row.reportID, employee: row.accountEmail,
      date: row.created, merchant: row.merchant, amountMinor: Math.round(Number(row.amount) * 100), currency: row.currency,
      category: row.category, glCode: row.categoryGlCode, tag: row.tag, comment: row.comment, reimbursable: row.reimbursable === 'true',
      billable: row.billable === 'true', distance: null,
      receipt: { id: row.receiptID, filename: row.receiptFilename, url: row['receiptObject.url'],
        ...(file ? { name: row.receiptFilename, sha256: sha(file), size: file.length, mediaType: 'image/png' } : {}) },
      mappedStatus: report.status, originalAmountMinor: Math.round(Number(row.originalAmount) * 100), originalCurrency: row.originalCurrency, inserted: row.inserted,
    })
    assert.deepEqual(report, { id: `expensify:report:${row.reportID}`, kind: 'report', source: 'expensify', reportId: row.reportID, name: row.reportName,
      employee: row.accountEmail, manager: row.managerEmail, sourceStatus: row.status, status: ['reimbursed', 'submitted', 'approved', 'closed', 'open'][i],
      submitted: row.submitted, approved: row.approved, reimbursed: row.reimbursed, totalMinor: Math.round(Number(row.reportTotal) * 100),
      expenses: 5, currency: row.currency, policyId: row.policyID, displayStatus: row.displayStatus })
  }
  const refund = history.find(e => e.transactionId === byTransaction(0, 2))
  assert.equal(refund.amountMinor, -915)
  const converted = history.find(e => e.transactionId === byTransaction(0, 1))
  assert.deepEqual([converted.amountMinor, converted.currency, converted.originalAmountMinor, converted.originalCurrency, converted.currencyConversionRate],
    [1835, 'USD', 1330, 'CAD', '1.3796992481'])

  const committed = await snapshot()
  const replay = await moveExpensify(post, { ...input, apply: true })
  assert.equal(replay.rosterChanged, false)
  assert.deepEqual(replay.job, result.job)
  assert.deepEqual(await snapshot(), committed)
  assert.deepEqual(await h.get('import'), imported)

  // The employee can authenticate via their ordinary sign-in, without any invite.
  const signIn = await h.send('/auth/magic-link', { email: 'ines.sato@example.com', returnTo: '/app' }, '', { 'CF-Connecting-IP': '192.0.2.24' })
  assert.equal(signIn.status, 202)
  assert.equal(h.messages.length, 1)
  assert.match(h.messages[0].subject, /sign.in/i)
  const employee = await h.confirmMail('ines.sato@example.com', { 'CF-Connecting-IP': '192.0.2.24' })
  const own = await h.get('import/expensify/history', employee)
  assert.deepEqual(own.history, history.filter(r => r.employee === 'ines.sato@example.com'))
  await h.get('import', employee, 403)
  await h.post('import/preview', roster, employee, 403)
  assert.equal((await h.send(`/api/coaster/import/expensify/receipts/${byTransaction(1, 0)}`, undefined, employee)).status, 404)
  const original = await fetch(h.origin + `/api/coaster/import/expensify/receipts/${byTransaction(0, 0)}`, { headers: { cookie: employee } })
  assert.equal(original.status, 200)
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), await readFile(receiptPaths[0]))
  assert.equal((await h.send(`/api/coaster/import/expensify/receipts/${byTransaction(0, 1)}`, undefined, employee)).status, 404)

  await h.post('settings/members', { email: 'ines.sato@example.com', name: 'Inés Sato', employee: true, active: false })
  const afterDeactivation = await h.post('import/preview', roster)
  assert.ok(afterDeactivation.summary.notCarried.some(row => row.entity === 'members' && /different access/.test(row.reason)))
  await h.post('settings/members/erase', { email: 'ines.sato@example.com' })
  const afterErasure = await h.post('import/preview', roster)
  assert.ok(afterErasure.summary.notCarried.some(row => row.entity === 'members' && /erased/.test(row.reason)))
})

test('MOVE-001 privately signed receipt links are left behind and receipt files remain usable', async t => {
  const h = await harness()
  t.after(() => h.close())
  await h.post('settings/business', { name: 'Aster Fieldworks', currency: 'USD', timezone: 'America/Toronto' })
  const { headers, rows } = parseCsv(await readFile(reports, 'utf8'))
  const csvRows = rows.filter(row => row.reportID === byReport(1))
  csvRows[0]['receiptObject.url'] += '?sig=removed'
  const encode = () => [headers.join(','), ...csvRows.map(row => headers.map(h => '"' + row[h].replaceAll('"', '""') + '"').join(','))].join('\n')
  const upload = { source: 'expensify', filename: 'signed-refs.csv', csv: encode(),
    mapping: { format: 'integration-server', date: 'YYYY-MM-DD' },
    receipts: [{ name: 'bistro.png', base64: (await readFile(receiptPaths[0])).toString('base64') }] }
  const preview = await h.post('import/preview', upload)
  assert.ok(preview.summary.diagnostics.some(row => row.code === 'PRIVATE_RECEIPT_URL' && row.sourceId === byTransaction(0, 0)))
  const { job } = await h.post('import/commit', { ...upload, fingerprint: preview.fingerprint })
  const status = await h.post('import/status', { id: job.id, mappingVersion: job.mappingVersion, source: 'expensify' })
  assert.deepEqual(status.originals.find(x => x.name === 'signed-refs.csv').original, { status: 'unavailable', reason: 'credentials-removed' })
  const expense = (await h.get('import')).history.find(row => row.transactionId === byTransaction(0, 0))
  assert.equal(expense.receipt.url, '')
  assert.equal(expense.receipt.sha256, sha(await readFile(receiptPaths[0])))
  csvRows[1].receiptFilename = csvRows[0].receiptFilename
  const ambiguous = await h.post('import/preview', { ...upload, csv: encode() })
  assert.deepEqual(ambiguous.summary.reconciliation.receiptReferences, counts(2, 0))
  assert.deepEqual(ambiguous.summary.reconciliation.receiptFiles, counts(1, 0))
  assert.equal(ambiguous.summary.diagnostics.filter(d => d.message.includes('distinct receipts')).length, 3)
  assert.deepEqual(h.outbound, [])
})
