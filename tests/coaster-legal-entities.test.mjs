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
    for (const [claim, entityId, total] of [[a, harbour.id, 1850], [b, finch.id, 3200], [original, null, 880]]) {
      const batch = await h.post('batches', { claims: [claim.id] }, t.morgan)
      const read = await h.get(`batches/${batch.id}`, t.morgan)
      assert.deepEqual([read.batch.entity_id, read.batch.total_minor, read.claims.map(c => c.claim_id)], [entityId, total, [claim.id]])
    }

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
  } finally { await h.close() }
})
