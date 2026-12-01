import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agency, harness, receipt } from './harness.mjs'

test('ADMIN-004 employees file for their assigned entities and finance reports and batches each separately', async () => {
  const h = await harness()
  try {
    const t = await agency(h)
    const employee = 'sam@harbourfinch.example'
    const legacy = await h.post('claims', { title: 'Original business claim' }, t.sam)
    assert.equal(legacy.entity_id, null)

    await h.post('settings/entities', { name: 'Harbour Services' }, t.morgan, 403)
    await h.post('settings/entities', { name: 'Overseas', currency: 'CAD' }, h.owner, 400)
    const harbour = await h.post('settings/entities', { name: 'Harbour Services', currency: 'AUD' })
    const finch = await h.post('settings/entities', { name: 'Finch Operations' })
    assert.equal(finch.currency, 'AUD')
    await h.post('settings/entities', { name: 'harbour services' }, h.owner, 409)

    const assign = (entity, assigned, cookie = h.owner, status = 200) =>
      h.post(`settings/entities/${entity.id}/members`, { employee, assigned }, cookie, status)
    await assign(finch, true, t.sam, 403)
    await assign(harbour, true)
    const sam = await h.get('state', t.sam)
    assert.deepEqual(sam.claimEntities, [{ id: harbour.id, name: harbour.name }])
    assert.equal(sam.legalEntitySettings, null)
    const denied = await h.post('claims', { title: 'Unassigned claim', entityId: finch.id }, t.sam, 403)
    assert.match(denied.error, /assigned to you/)
    assert.deepEqual((await h.get('state', t.sam)).claims.map(c => c.id), [legacy.id])
    await h.get('spend?by=entity&from=2026-06-01&to=2026-06-30', t.sam, 403)

    await assign(finch, true)
    const settings = (await h.get('state')).legalEntitySettings
    assert.equal(settings.assignments.filter(a => a.employee_email === employee).length, 2)
    assert.equal((await h.get('state', t.sam)).claimEntities.length, 2)
    assert.deepEqual((await h.get('state', t.alex)).claimEntities, [])

    const file = async (claim, amount, fixture) => {
      const uploaded = fixture && await h.post(`claims/${claim.id}/receipts`, { version: claim.version, ...(await receipt(fixture)) }, t.sam)
      const item = uploaded ? { version: uploaded.claim.version, receipt: uploaded.receipt, kind: 'receipt',
        date: '2026-06-10', merchant: claim.title, amount, allocations: [{ category: t.c.office }],
      } : { version: claim.version, kind: 'mileage', date: '2026-06-10', merchant: claim.title,
        distance: '10', description: 'Client visit', allocations: [{ category: t.c.car }] }
      const withItem = await h.post(`claims/${claim.id}/items`, item, t.sam)
      const submitted = await h.post(`claims/${claim.id}/submit`, { version: withItem.version }, t.sam)
      return h.post(`claims/${claim.id}/decision`, {
        revision: submitted.revision, version: submitted.version, decision: 'approved', acknowledge: true,
      }, t.priya)
    }
    const draft = (entity, title) => h.post('claims', { title, entityId: entity.id }, t.sam)
    const a = await file(await draft(harbour, 'Harbour supplies'), '18.50', 'hotel')
    const b = await file(await draft(finch, 'Finch supplies'), '32.00', 'uber')
    const original = await file(legacy)
    const detail = await h.get(`claims/${b.id}`, t.morgan)
    assert.equal(detail.claim.entity_name, finch.name)
    assert.equal(detail.revisions[0].snapshot.entityId, finch.id)

    await assign(finch, false)
    await h.post('claims', { title: 'Revoked assignment', entityId: finch.id }, t.sam, 403)
    const url = 'spend?by=entity&from=2026-06-01&to=2026-06-30'
    const spend = await h.get(url, t.morgan)
    assert.equal(spend.totalMinor, 5930)
    assert.deepEqual(spend.groups.map(g => [g.key, g.label, g.approvedMinor, g.pendingMinor]), [
      [finch.id, finch.name, 3200, 0],
      [harbour.id, harbour.name, 1850, 0],
      ['primary', 'Harbour & Finch Studio', 880, 0],
    ])
    const drill = await h.get(`${url}&key=${finch.id}`, t.morgan)
    assert.deepEqual(drill.lines.map(l => [l.claim, l.entityId, l.amountMinor]), [[b.id, finch.id, 3200]])

    for (const claims of [[a.id, b.id], [a.id, original.id]]) {
      const mixed = await h.post('batches', { claims }, t.morgan, 409)
      assert.match(mixed.error, /one legal entity/)
    }
    assert.deepEqual((await h.get('state', t.morgan)).batches, [])
    const manual = []
    for (const [claim, entityId, total] of [[a, harbour.id, 1850], [b, finch.id, 3200], [original, null, 880]]) {
      const batch = await h.post('batches', { claims: [claim.id] }, t.morgan)
      manual.push(batch)
      const read = await h.get(`batches/${batch.id}`, t.morgan)
      assert.deepEqual([read.batch.entity_id, read.batch.total_minor, read.claims.map(c => c.claim_id)], [entityId, total, [claim.id]])
    }
    const reviewed = await Promise.all(manual.map(batch => h.post(`batches/${batch.id}/approve`, {
      version: batch.version, expectedTotal: batch.total_minor,
    }, t.morgan)))
    const payroll = `batches/${reviewed[0].id}/payroll`, providerCalls = h.outbound.length
    assert.deepEqual(await h.get(payroll), { handoff: null, lines: [], payrolls: [] })
    assert.match((await h.post(payroll, { version: reviewed[0].version, consent: true }, h.owner, 409)).error, /only primary-entity/)
    assert.equal(h.outbound.length, providerCalls)
    const paid = await h.paid(reviewed[0].id, reviewed[0].version, { reference: 'Harbour bank transfer', paidOn: '2026-06-12' }, t.morgan)
    assert.deepEqual([paid.status, paid.entity_id], ['reimbursed', harbour.id])
    await h.post('accounting/desktop/connect', { consent: true, company: 'Primary company.QBW' })
    const desktop = await h.post('accounting/desktop/sync', {})
    assert.deepEqual(desktop.requests.filter(r => r.kind === 'BillAdd').map(r => r.source), [`bill:${manual[2].id}:${employee}`])
    const singleIif = await h.send(`/api/coaster/batches/${manual[0].id}/accounting.iif`, undefined, t.morgan)
    assert.equal(singleIif.status, 200)
    assert.match(singleIif.text, /Harbour supplies/)
    const mixedIif = await h.get('exports/accounting.iif?from=2000-01-01&to=2099-12-31', t.morgan, 409)
    assert.match(mixedIif.error, /Download each batch/)

    await assign(finch, true)
    const scheduledA = await file(await draft(harbour, 'Scheduled Harbour'), '21.00', 'officeworks')
    const scheduledB = await file(await draft(finch, 'Scheduled Finch'), '43.00', 'bistro')
    await h.post('settings/payment-controls', { payWeekday: 'Friday' })
    const worker = await h.mf.getWorker()
    for (const hour of ['00', '01']) {
      await worker.scheduled({ scheduledTime: new Date(`2026-06-12T${hour}:17:00Z`), cron: '17 * * * *' })
    }
    const scheduled = (await h.get('state', t.morgan)).batches.filter(batch => batch.created_by === 'pay schedule')
    assert.deepEqual(scheduled.map(batch => [batch.entity_id, batch.total_minor]), [[finch.id, 4300], [harbour.id, 2100]])
    assert.deepEqual((await h.get(`batches/${scheduled[0].id}`, t.morgan)).claims.map(c => c.claim_id), [scheduledB.id])
    assert.deepEqual((await h.get(`batches/${scheduled[1].id}`, t.morgan)).claims.map(c => c.claim_id), [scheduledA.id])

    const tripA = await draft(harbour, 'Harbour trip expenses')
    const tripB = await draft(finch, 'Finch trip expenses')
    await h.post(`claims/${tripA.id}/items`, {
      version: tripA.version, kind: 'mileage', date: '2026-06-10', merchant: 'Drive to client',
      distance: '15', description: 'Client visit', allocations: [{ category: t.c.car }],
    }, t.sam)
    const trip = { title: 'Grouped client trip', from: '2026-06-10', to: '2026-06-10' }
    const mixedTrip = await h.post('preparations/trip', { ...trip, claims: [tripA.id, tripB.id] }, t.sam, 409)
    assert.match(mixedTrip.error, /one legal entity/)
    const prepared = await h.post('preparations/trip', { ...trip, claims: [tripA.id] }, t.sam)
    const accept = `proposals/${prepared.id}/accept`
    await assign(harbour, false)
    await h.post(accept, {}, t.sam, 403)
    await assign(harbour, true)
    const grouped = await h.post(accept, {}, t.sam)
    assert.deepEqual([grouped.claim.entity_id, grouped.claim.total_minor], [harbour.id, 1320])

    let split = await draft(harbour, 'Split visit')
    for (const merchant of ['First client', 'Second client']) {
      split = await h.post(`claims/${split.id}/items`, {
        version: split.version, kind: 'mileage', date: '2026-07-10', merchant,
        distance: '12', allocations: [{ category: t.c.car }],
      }, t.sam)
    }
    const pending = await h.post(`claims/${split.id}/submit`, { version: split.version }, t.sam)
    const july = 'spend?by=entity&from=2026-07-01&to=2026-07-31'
    assert.deepEqual((await h.get(july, t.priya)).groups.map(g => [g.key, g.approvedMinor, g.pendingMinor]), [[harbour.id, 0, 2112]])
    const items = (await h.get(`claims/${split.id}`, t.sam)).items
    await h.post(`claims/${split.id}/decision`, {
      revision: pending.revision, version: pending.version, decision: 'approved', hold: [items[1].id], reason: 'Confirm the second route',
    }, t.priya)
    const splitDetail = await h.get(`claims/${split.id}`, t.sam)
    const held = splitDetail.revisions.at(-1).snapshot.split.heldClaim
    const heldDraft = (await h.get(`claims/${held}`, t.sam)).claim
    await h.post(`claims/${held}/release`, { version: heldDraft.version, reason: 'Route confirmed' }, t.priya)
    const heldDetail = await h.get(`claims/${held}`, t.sam)
    assert.deepEqual([heldDetail.claim.entity_id, heldDetail.revisions[0].snapshot.entityId], [harbour.id, harbour.id])
    assert.deepEqual((await h.get(july, t.morgan)).groups.map(g => [g.key, g.approvedMinor, g.pendingMinor]), [[harbour.id, 2112, 0]])
  } finally { await h.close() }
})
