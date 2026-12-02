import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { moveExpensify } from '../scripts/expensify/move-in.mjs'
import { parseCsv } from '../src/coaster/imports/csv-parser.mjs'
import { harness } from './harness.mjs'

const policyId = 'A57E000000000014'
const folder = 'tests/fixtures/expensify-aster'
const { headers, rows } = parseCsv(await readFile(folder + '/reports.csv', 'utf8'))
const one = { ...rows[0], reportTotal: rows[0].amount }
const mapping = { format: 'integration-server', date: 'YYYY-MM-DD', policyId }
function upload(records, options = mapping) {
  const quote = value => '"' + value.replaceAll('"', '""') + '"'
  const csv = [headers.join(','), ...records.map(row => headers.map(key => quote(row[key])).join(','))].join('\n')
  return { source: 'expensify', filename: 'reports.csv', csv, mapping: options }
}
async function setup(t) {
  const h = await harness()
  t.after(() => h.close())
  await h.post('settings/business', { name: 'Review', currency: 'USD', timezone: 'UTC' })
  return h
}

test('move-in matching policy and reports is a prerequisite to either commit', async t => {
  const h = await setup(t)
  const root = await mkdtemp(join(tmpdir(), 'coaster-policy-match-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const reports = join(root, 'reports.csv')
  await writeFile(reports, upload([{ ...one, policyID: 'B000000000000001' }]).csv)
  const result = await moveExpensify((op, body) => h.post('import/' + op, body),
    { policy: folder + '/source-policy.json', reports, policyId, taxCode: 'NONE', apply: true })
  assert.equal(result.applied, false)
  assert.deepEqual(result.history.counts.expenses, { input: 1, carried: 0, notCarried: 1 })
  assert.equal((await h.get('import')).jobs.length, 0)
  assert.equal(await h.db.prepare('SELECT count(*) AS n FROM oa_operators').first('n'), 1)
})

test('integration preview refuses unverified report totals, ambiguous flags and paid-status remapping', async t => {
  const h = await setup(t)
  for (const [name, file] of [
    ['missing source total', upload([{ ...one, reportTotal: '' }])],
    ['unknown reimbursement flag', upload([{ ...one, reimbursable: 'unavailable' }])],
    ['paid status changed to open', upload([one], { ...mapping, statuses: { Reimbursed: 'open' } })],
  ]) await t.test(name, async () => {
    const preview = await h.post('import/preview', file)
    assert.ok(preview.summary.errors.length)
    assert.deepEqual(preview.summary.reconciliation.expenses, { input: 1, carried: 0, notCarried: 1 })
    await h.post('import/commit', { ...file, fingerprint: preview.fingerprint }, h.owner, 409)
  })
})

test('missing transaction IDs and duplicate rows still count their source receipt references', async t => {
  const h = await setup(t)
  const preview = await h.post('import/preview', upload([one, one, { ...rows[1], transactionID: '' }]))
  assert.deepEqual(preview.summary.reconciliation.receiptReferences, { input: 3, carried: 0, notCarried: 3 })
})

test('changed history and equally priced replacement transactions are refused at preview before a new job', async t => {
  const h = await setup(t)
  const first = upload([one])
  const preview = await h.post('import/preview', first)
  await h.post('import/commit', { ...first, fingerprint: preview.fingerprint })
  for (const change of [{ merchant: 'Changed expense' }, { transactionID: 'different-transaction' }]) {
    await t.test(Object.keys(change)[0], async () => {
      const next = upload([{ ...one, ...change }])
      const reviewed = await h.post('import/preview', next)
      assert.ok(reviewed.summary.errors.length)
      assert.deepEqual([reviewed.counts.mapped, reviewed.counts.rejected], [0, 2])
      assert.deepEqual(reviewed.summary.reconciliation.reports, { input: 1, carried: 0, notCarried: 1 })
      await h.post('import/commit', { ...next, fingerprint: reviewed.fingerprint }, h.owner, 409)
      assert.equal((await h.get('import')).jobs.length, 1)
    })
  }
})

test('adopting a user does not activate an existing finance profile with no sign-in', async t => {
  const h = await setup(t)
  const email = 'office@example.com'
  await h.post('settings/members', { email, name: 'Finance', employee: true, finance: true })
  const data = { source: 'expensify', policyExport: JSON.stringify({ responseCode: 200,
    policyInfo: { [policyId]: { employees: [{ email, role: 'user' }] } } }), mapping: { policyId, activeRoster: true, taxCode: 'NONE' } }
  const preview = await h.post('import/preview', data)
  assert.deepEqual(preview.summary.counts.members, { input: 1, carried: 0, notCarried: 1 })
  await h.post('import/commit', { ...data, fingerprint: preview.fingerprint })
  assert.equal(await h.db.prepare('SELECT count(*) AS n FROM oa_operators WHERE email=?').bind(email).first('n'), 0)
})

test('a report-only export row carries a zero-expense report without inventing an expense', async t => {
  const h = await setup(t)
  const reportFields = ['reportID', 'reportName', 'accountEmail', 'managerEmail', 'status', 'currency', 'policyID', 'displayStatus']
  const row = Object.fromEntries(headers.map(key => [key, reportFields.includes(key) ? one[key] : '']))
  const file = upload([{ ...row, reportTotal: '0.00' }])
  file.csv = file.csv.replace('\n', ',recordType\n') + ',report'
  const preview = await h.post('import/preview', file)
  assert.deepEqual(preview.summary.errors, [])
  assert.deepEqual(preview.summary.reconciliation.expenses, { input: 0, carried: 0, notCarried: 0 })
  await h.post('import/commit', { ...file, fingerprint: preview.fingerprint })
  const { history } = await h.get('import')
  assert.deepEqual(history.map(row => [row.reportId, row.expenses, row.totalMinor]), [[one.reportID, 0, 0]])
})

test('a different export cannot bring an erased employee or approver back into history', async t => {
  const h = await setup(t)
  const email = one.accountEmail
  await h.post('settings/members', { email, name: 'Former member', employee: true, active: false })
  await h.post('settings/members/erase', { email })
  for (const row of [one, { ...one, accountEmail: 'another@example.com', managerEmail: email.toUpperCase() }]) {
    await h.post('import/preview', upload([row]), h.owner, 409)
  }
})

test('an import audit records both people when a full delegate acts for the owner', async t => {
  const h = await setup(t)
  const ownerEmail = 'owner@harbourfinch.example'
  await h.post('settings/members', { email: ownerEmail, name: 'Owner', employee: true, active: true })
  const email = 'delegate@example.com', person = await h.person(email, { employee: true })
  await h.post('delegates', { delegate: email, level: 'full' })
  const file = upload([one])
  const p = await h.post('import/preview?actingFor=' + ownerEmail, file, person)
  await h.post('import/commit?actingFor=' + ownerEmail, { ...file, fingerprint: p.fingerprint }, person)
  const event = await h.db.prepare("SELECT actor_email,detail FROM c_events WHERE action='import-committed'").first()
  assert.deepEqual([event.actor_email, JSON.parse(event.detail).actingFor], [email, ownerEmail])
})

test('the source export must account for every selected report before writing the files', async t => {
  const { spawnSync } = await import('node:child_process')
  const { existsSync } = await import('node:fs')
  const root = await mkdtemp(join(tmpdir(), 'expensify-export-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const output = join(root, 'source')
  const responses = ['generated.csv', upload([one]).csv, await readFile(folder + '/source-policy.json', 'utf8')]
  const preload = 'const responses = ' + JSON.stringify(responses) + '; globalThis.fetch = async () => new Response(responses.shift());'
  const run = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    'scripts/expensify/export.mjs', '--consent', '--reports', one.reportID + ',R00MISSING', '--policies', policyId,
    '--template', 'scripts/expensify/report-template.ftl', '--output', output],
  { encoding: 'utf8', env: { EXPENSIFY_PARTNER_USER_ID: 'local-test-id', EXPENSIFY_PARTNER_USER_SECRET: 'local-test-value' } })
  assert.equal(run.status, 1)
  assert.match(run.stderr, /R00MISSING/)
  assert.equal(existsSync(output), false)
})

test('previously imported paid history stays closed at the native carry door', async t => {
  const h = await setup(t)
  const email = 'owner@harbourfinch.example'
  const id = (await h.post('settings/categories', { name: 'Meals', accountCode: '6200', taxCode: 'NONE' })).id
  const file = upload([{ ...one, accountEmail: email, comment: 'Rail', tag: '' }], { date: 'YYYY-MM-DD', statuses: { Reimbursed: 'open' } })
  const p = await h.post('import/preview', file)
  await h.post('import/commit', { ...file, fingerprint: p.fingerprint })
  await h.post('import/carry', { report: one.reportID, categories: { [one.transactionID]: id } }, h.owner, 409)
  assert.equal((await h.get('state')).claims.length, 0)
})

test('erasure withdraws originals and source fields that use the export spelling of an email', async t => {
  const h = await setup(t)
  const email = one.accountEmail
  await h.post('settings/members', { email, name: 'Former traveler', employee: true, active: false })
  const file = upload([{ ...one, accountEmail: email.toUpperCase(), comment: 'Travel' }])
  const p = await h.post('import/preview', file)
  const { job } = await h.post('import/commit', { ...file, fingerprint: p.fingerprint })
  await h.post('settings/members/erase', { email })
  const status = await h.post('import/status', { source: 'expensify', id: job.id, mappingVersion: job.mappingVersion })
  assert.equal(status.originals.some(o => o.original.status === 'retained'), false)
  const history = (await h.get('import')).history
  assert.equal(history.find(r => r.kind === 'expense').amountMinor, 2450)
  assert.equal(history.find(r => r.kind === 'report').totalMinor, 2450)
  const plans = await h.db.prepare('SELECT plan_json FROM ik_jobs UNION ALL SELECT body FROM ik_d1_plan_chunks').all()
  assert.ok(plans.results.every(r => !r.plan_json.toLowerCase().includes(email)))
})

test('the move-in receipt identifies unmapped upstream fields on the affected report and expense', async t => {
  const h = await setup(t)
  const file = upload([one])
  file.csv = file.csv.replace('\n', ',unmappedReportFields,unmappedExpenseFields\n') + ',approvers,taxAmount'
  const p = await h.post('import/preview', file)
  assert.deepEqual(p.summary.errors, [])
  const notes = p.summary.diagnostics.filter(d => d.code === 'UNMAPPED_SOURCE_FIELDS')
  assert.deepEqual(notes.map(d => [d.kind, d.sourceId, d.field]), [
    ['report', one.reportID, 'approvers'], ['expense', one.transactionID, 'taxAmount'],
  ])
  await h.post('import/commit', { ...file, fingerprint: p.fingerprint })
  assert.equal((await h.get('import')).history.length, 2)
})
