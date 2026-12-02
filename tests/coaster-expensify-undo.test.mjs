import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { moveExpensify } from '../scripts/expensify/move-in.mjs'
import { harness } from './harness.mjs'

test('MOVE-001 undoing a move-in revokes untouched imported access and preserves later native work', async t => {
  const h = await harness()
  t.after(() => h.close())
  await h.post('settings/business', { name: 'Review', currency: 'USD', timezone: 'UTC' })
  const root = await mkdtemp(join(tmpdir(), 'expensify-undo-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const policy = join(root, 'policy.json'), reports = join(root, 'reports.csv')
  const policyId = 'A000000000000001', email = 'admin@example.com'
  await writeFile(policy, JSON.stringify({ responseCode: 200, policyInfo: { [policyId]: {
    employees: [{ email, role: 'admin' }], categories: [{ name: 'Moved meals', enabled: true, glCode: '6200' }],
  } } }))
  await writeFile(reports, 'reportID,reportName,accountEmail,status,transactionID,created,merchant,amount,currency,policyID,reportTotal,reimbursable,billable,isDistance\n' +
    `R1,Travel,${email},Open,T1,2026-10-01,Rail,12.34,USD,${policyId},12.34,true,false,false\n`)
  const result = await moveExpensify((action, data) => h.post('import/' + action, data),
    { policy, reports, policyId, taxCode: 'NONE', apply: true })
  assert.ok(result.applied)
  const liveAccess = () => h.db.prepare(`SELECT count(*) AS n FROM oa_operators o JOIN c_members m ON m.email=o.email
    WHERE o.email=? AND o.status='active' AND m.active=1 AND m.is_admin=1`).bind(email).first('n')
  assert.equal(await liveAccess(), 1)
  const later = await h.post('settings/categories', { name: 'Added after move-in', accountCode: '6201', taxCode: 'NONE' })
  for (const job of (await h.get('import')).jobs) {
    const done = await h.post('import/undo', { source: job.source, id: job.id, mappingVersion: job.mappingVersion })
    assert.equal(done.job.state, 'undone')
  }
  assert.deepEqual((await h.get('import')).history, [])
  assert.ok((await h.get('state')).categories.some(c => c.id === later.id))
  assert.deepEqual({
    activeImportedAdmins: await liveAccess(),
    untouchedImportedCategories: await h.db.prepare("SELECT count(*) AS n FROM c_categories WHERE name='Moved meals' AND active=1").first('n'),
  }, { activeImportedAdmins: 0, untouchedImportedCategories: 0 })
})
