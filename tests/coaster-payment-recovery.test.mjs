import assert from 'node:assert/strict'
import { test } from 'node:test'
import { harness } from './harness.mjs'

test('PAY-001 recovers one employee’s R03 bank return in a two-employee batch exactly once', async () => {
  const h = await harness()
  try {
    await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/New_York' })
    const { id: category } = await h.post('settings/categories', { name: 'Travel', accountCode: '6200', taxCode: 'NONE' })
    const approver = 'priya@harbourfinch.example', employee = 'sam@harbourfinch.example'
    const manager = await h.person(approver, { manager: true })
    const finance = await h.person('morgan@harbourfinch.example', { finance: true })
    const sam = await h.person(employee, { employee: true }, approver)
    const alexEmail = 'alex@harbourfinch.example'
    const alex = await h.person(alexEmail, { employee: true }, approver)
    const auditor = await h.person('auditor@harbourfinch.example', { auditor: true })
    const approve = async (title, amount, person) => {
      let claim = await h.post('claims', { title }, person)
      claim = await h.post(`claims/${claim.id}/items`, {
        version: claim.version, kind: 'receipt', date: '2026-10-06', merchant: title, amount, allocations: [{ category }],
      }, person)
      claim = await h.post(`claims/${claim.id}/submit`, { version: claim.version }, person)
      return h.post(`claims/${claim.id}/decision`, { version: claim.version, revision: claim.revision, decision: 'approved' }, manager)
    }
    const first = await approve('Sam taxi', '12.34', sam)
    const second = await approve('Sam train', '10.16', sam)
    const other = await approve('Alex train', '33.45', alex)
    let batch = await h.post('batches', { claims: [first.id, second.id, other.id] }, finance)
    const root = `batches/${batch.id}`
    const returned = { employee, code: 'R03', returnedOn: '2026-10-09' }
    const replacement = { employee, reference: 'ACH-SAM-NEW', paidOn: '2026-10-12' }
    await h.post(root + '/return', { ...returned, version: batch.version }, finance, 409)
    batch = await h.post(root + '/approve', { version: batch.version, expectedTotal: 5595 }, finance)
    batch = await h.paid(batch.id, batch.version, { reference: 'ACH-BATCH-ORIGINAL', paidOn: '2026-10-08' }, finance)
    const before = await h.get(root, finance)
    const originalOther = await h.get(`claims/${other.id}`, alex)
    const exportBefore = (await h.send('/api/coaster/' + root + '/reimbursements.csv', undefined, finance)).text
    const keysBefore = (await h.db.prepare('SELECT * FROM c_reimbursement_keys ORDER BY key').all()).results
    const outboundBefore = h.outbound.length
    assert.equal(originalOther.claim.status, 'reimbursed')
    assert.ok(before.bankReturnCodes.some(option => option.value === 'R03'))
    assert.deepEqual((await h.get(root, auditor)).bankReturnCodes, [])

    for (const person of [sam, manager, auditor]) {
      await h.post(root + '/return', { ...returned, version: batch.version }, person, 403)
      await h.post(root + '/replacement', { ...replacement, version: batch.version }, person, 403)
    }
    await h.get(root, sam, 403)
    await h.get(`claims/${first.id}`, alex, 403)
    assert.equal((await h.send('/api/coaster/' + root + '/return', { ...returned, version: batch.version }, finance, {
      origin: 'https://elsewhere.example',
    })).status, 403)
    await h.post(root + '/replacement', { ...replacement, version: batch.version }, finance, 409)
    await h.post(root + '/return', { ...returned, employee: 'outsider@example.test', version: batch.version }, finance, 404)
    await h.post(root + '/return', { ...returned, code: 'R99', version: batch.version }, finance, 400)
    await h.post(root + '/return', { ...returned, returnedOn: '2026-99-99', version: batch.version }, finance, 400)
    await h.post(root + '/return', { ...returned, returnedOn: '2026-10-07', version: batch.version }, finance, 400)
    batch = await h.post(root + '/return', { ...returned, version: batch.version, amountMinor: 1, reason: 'Forged reason' }, finance)
    await h.post(root + '/return', { ...returned, version: batch.version }, finance, 409)

    let detail = await h.get(root, finance)
    const samPayment = detail.people.find(p => p.email === employee).paymentRecovery
    assert.deepEqual(samPayment, {
      amountMinor: 2250, dueMinor: 2250, code: 'R03', reason: 'The bank could not find the account',
      returnedOn: returned.returnedOn, originalReference: 'ACH-BATCH-ORIGINAL', replacement: null,
    })
    assert.equal(detail.people.find(p => p.email === alexEmail).paymentRecovery, null)
    for (const [claim, dueMinor] of [[first, 1234], [second, 1016]]) {
      const employeeView = await h.get(`claims/${claim.id}`, sam)
      assert.deepEqual(employeeView.paymentRecovery, { ...samPayment, amountMinor: dueMinor, dueMinor })
      assert.ok(!JSON.stringify(employeeView).includes(alexEmail))
    }
    const employeeState = await h.get('state', sam)
    assert.deepEqual(employeeState.claims.map(c => c.payment_returned), [1, 1])
    assert.equal((await h.get('state', finance)).batches.find(b => b.id === batch.id).payment_returned, 1)
    assert.deepEqual(await h.get(`claims/${other.id}`, alex), originalOther)

    await h.post('settings/retention', { years: 1 })
    const returnedAt = (await h.get(`claims/${first.id}`, sam)).claim.updated_at
    await (await h.mf.getWorker()).scheduled({ scheduledTime: new Date(Date.parse(returnedAt) + 370 * 86400000), cron: '17 * * * *' })
    assert.equal((await h.get('retention')).proposal, null, 'an outstanding return keeps the paid batch out of expiry')

    await h.post(root + '/replacement', { ...replacement, version: before.batch.version }, finance, 409)
    await h.post(root + '/replacement', { ...replacement, version: batch.version, paidOn: '2026-10-08' }, finance, 400)
    await h.post(root + '/replacement', { ...replacement, version: batch.version, reference: 'ACH-BATCH-ORIGINAL' }, finance, 400)
    const submit = () => h.send('/api/coaster/' + root + '/replacement', { ...replacement, version: batch.version }, finance)
    const attempts = await Promise.all([submit(), submit()])
    assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409])
    const finalBatch = attempts.find(r => r.status === 200).value
    await h.post(root + '/replacement', { ...replacement, reference: 'ANOTHER-REFERENCE', version: finalBatch.version }, finance, 409)
    await h.post(root + '/return', { ...returned, version: finalBatch.version }, finance, 409)

    detail = await h.get(root, finance)
    assert.deepEqual(detail.people.find(p => p.email === employee).paymentRecovery, {
      ...samPayment, dueMinor: 0, replacement: { reference: replacement.reference, paidOn: replacement.paidOn },
    })
    const recovered = await h.get(`claims/${first.id}`, sam)
    assert.equal(recovered.paymentRecovery.dueMinor, 0)
    assert.deepEqual(recovered.paymentRecovery.replacement, { reference: replacement.reference, paidOn: replacement.paidOn })
    assert.deepEqual(await h.get(`claims/${other.id}`, alex), originalOther)
    assert.equal((await h.get('state', finance)).batches.find(b => b.id === batch.id).payment_returned, 0)
    assert.equal(detail.batch.total_minor, 5595)
    assert.equal(detail.batch.paid_reference, 'ACH-BATCH-ORIGINAL')
    assert.equal((await h.send('/api/coaster/' + root + '/reimbursements.csv', undefined, finance)).text, exportBefore)
    assert.deepEqual((await h.db.prepare('SELECT * FROM c_reimbursement_keys ORDER BY key').all()).results, keysBefore)
    const history = (await h.get('history', finance)).lines.filter(line => line.action.startsWith('reimbursement-'))
    assert.deepEqual(history.map(line => line.action), ['reimbursement-returned', 'reimbursement-returned', 'reimbursement-replaced', 'reimbursement-replaced'])
    assert.deepEqual(history.map(line => line.detail.amountMinor), [1234, 1016, 1234, 1016])
    assert.ok(history.every((line, i) => line.actor_email === 'morgan@harbourfinch.example' &&
      line.channel === 'app' && line.batch?.id === batch.id && line.detail.originalReference === 'ACH-BATCH-ORIGINAL' &&
      (!i || line.seq > history[i - 1].seq)))
    assert.equal(h.outbound.length, outboundBefore, 'reconciliation does not submit a bank payment')
  } finally {
    await h.close()
  }
})
