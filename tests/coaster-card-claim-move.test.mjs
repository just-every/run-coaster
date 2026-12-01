import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { agency, harness } from './harness.mjs'

test('FEED-004 an employee moves a matched company-card expense onto a trip and batches only out-of-pocket spend', async () => {
  const h = await harness()
  try {
    const { c, sam, alex, priya, morgan, jordan } = await agency(h)
    const employee = 'sam@harbourfinch.example', issuer = 'Synthetic Card'
    await h.post('statements/cards', { issuer, last4: '1111', employee })
    const statement = {
      format: 'ofx', name: 'synthetic-card.ofx', issuer, category: c.office,
      content: await readFile('tests/fixtures/statements/synthetic-card.ofx', 'utf8'),
    }
    const preview = await h.post('statements/preview', statement, morgan)
    const imported = await h.post('statements/commit', { ...statement, fingerprint: preview.fingerprint }, morgan)
    const [source] = imported.claims
    const trip = await h.post('claims', { title: 'Client trip' }, sam)
    const cash = await h.post(`claims/${trip.id}/items`, {
      version: trip.version, kind: 'receipt', date: '2026-10-02', merchant: 'Airport shuttle',
      amount: '31.40', category: c.travel, explanation: 'Receipt unavailable for the shuttle fare',
    }, sam)
    const firstSubmission = await h.post(`claims/${trip.id}/submit`, { version: cash.version }, sam)
    const returned = await h.post(`claims/${trip.id}/decision`, {
      version: firstSubmission.version, revision: firstSubmission.revision, decision: 'returned', reason: 'Include the company-card expense',
    }, priya)

    const bytes = await readFile('tests/fixtures/receipts/bistro.png')
    const form = new FormData()
    form.append('file', new Blob([bytes], { type: 'image/png' }), 'bistro.png')
    form.append('source', 'upload')
    const request = new Request(h.origin + '/api/coaster/receipt-inbox', {
      method: 'POST', headers: { origin: h.origin, cookie: sam }, body: form,
    })
    const uploaded = await h.mf.dispatchFetch(request.url, {
      method: request.method, headers: Object.fromEntries(request.headers), body: await request.arrayBuffer(),
    })
    assert.equal(uploaded.status, 200)
    const { receipt } = await uploaded.json()
    await h.post(`receipt-inbox/${receipt.id}/card-match`, {
      expectedSequence: 0, enabled: true, merchant: 'Harbour View Bistro', date: '2026-10-02',
      total: '48.20', currency: 'AUD', last4: '1111', notice: receipt.matchChoice.notice,
    }, sam)
    await (await h.mf.getWorker()).scheduled({ scheduledTime: Date.parse('2026-10-05T02:00:00Z'), cron: '17 * * * *' })
    const before = await h.get(`claims/${source}`, sam)
    const card = before.items.find(i => i.merchant === 'Harbour View Bistro')
    assert.ok(card.receipt_id && card.card_match_basis && card.card_transaction_key)
    assert.deepEqual(before.spend, { companyCardMinor: 19165, outOfPocketMinor: 0, totalMinor: 19165 })
    const targetBefore = await h.get(`claims/${trip.id}`, sam)
    assert.deepEqual(targetBefore.spend, { companyCardMinor: 0, outOfPocketMinor: 3140, totalMinor: 3140 })

    const path = `claims/${source}/items/move`
    const move = { item: card.id, version: before.claim.version, target: trip.id, targetVersion: returned.version }
    const foreign = await h.post('claims', { title: 'Another employee’s trip' }, alex)
    await h.post(path, { ...move, target: foreign.id, targetVersion: foreign.version }, sam, 403)
    await h.post(path, move, alex, 403)
    await h.post(path, move, h.owner, 403)
    await h.post(path, { ...move, targetVersion: trip.version }, sam, 409)
    await h.post(path, { ...move, version: before.claim.version - 1 }, sam, 409)
    await h.post(path, { ...move, target: source, targetVersion: move.version }, sam, 409)
    await h.post(`claims/${trip.id}/items/move`, {
      item: targetBefore.items[0].id, version: returned.version, target: source, targetVersion: move.version,
    }, sam, 404)
    assert.deepEqual(await h.get(`claims/${source}`, sam), before)
    assert.deepEqual(await h.get(`claims/${trip.id}`, sam), targetBefore)

    const attempts = await Promise.all([h.send(`/api/coaster/${path}`, move, sam), h.send(`/api/coaster/${path}`, move, sam)])
    assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409])
    const sourceAfter = await h.get(`claims/${source}`, sam)
    const targetAfter = await h.get(`claims/${trip.id}`, sam)
    assert.deepEqual(sourceAfter.spend, { companyCardMinor: 14345, outOfPocketMinor: 0, totalMinor: 14345 })
    assert.deepEqual(targetAfter.spend, { companyCardMinor: 4820, outOfPocketMinor: 3140, totalMinor: 7960 })
    assert.deepEqual([sourceAfter.claim.version, targetAfter.claim.version], [move.version + 1, move.targetVersion + 1])
    assert.deepEqual([sourceAfter.claim.total_minor, targetAfter.claim.total_minor], [0, 3140])
    assert.deepEqual(targetAfter.revisions, targetBefore.revisions)
    assert.deepEqual(sourceAfter.items.map(i => i.id), before.items.filter(i => i.id !== card.id).map(i => i.id))
    assert.deepEqual(targetAfter.items.map(i => i.id), [targetBefore.items[0].id, card.id])
    const moved = targetAfter.items[1]
    for (const field of ['card_charge_id', 'card_transaction_key', 'amount_minor', 'merchant', 'spent_on', 'allocations', 'receipt_sha256', 'card_match_basis']) {
      assert.deepEqual(moved[field], card[field], field)
    }
    assert.ok(sourceAfter.receipts.some(r => r.id === card.receipt_id))
    assert.ok(targetAfter.receipts.some(r => r.id === moved.receipt_id && r.sha256 === card.receipt_sha256))
    const download = await h.mf.dispatchFetch(`${h.origin}/api/coaster/receipts/${moved.receipt_id}`, { headers: { cookie: sam } })
    assert.equal(download.status, 200)
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes)
    const original = (await h.get('receipt-inbox', sam)).receipts.find(r => r.id === receipt.id)
    assert.deepEqual([original.attachment.claimId, original.attachment.itemId], [trip.id, card.id])
    assert.equal(original.lifecycle.filter(e => e.kind === 'attached').length, 1)
    const reviewer = await h.get(`claims/${trip.id}`, priya)
    assert.equal(reviewer.items.find(i => i.id === moved.id).receipt_id, null)
    assert.ok(!reviewer.receipts.some(r => r.id === moved.receipt_id))
    const privateDownload = await h.mf.dispatchFetch(`${h.origin}/api/coaster/receipts/${moved.receipt_id}`, { headers: { cookie: priya } })
    assert.equal(privateDownload.status, 404)

    const submitted = await h.post(`claims/${trip.id}/submit`, { version: targetAfter.claim.version }, sam)
    await h.post(`claims/${trip.id}/items/move`, {
      item: card.id, version: submitted.version, target: source, targetVersion: sourceAfter.claim.version,
    }, sam, 409)
    const frozen = (await h.get(`claims/${trip.id}`, priya)).revisions.at(-1).snapshot
    assert.equal(frozen.items.find(i => i.id === card.id).receipt.sha256, card.receipt_sha256)
    const approved = await h.post(`claims/${trip.id}/decision`, {
      version: submitted.version, revision: submitted.revision, decision: 'approved', acknowledge: true,
    }, priya)
    const batch = await h.post('batches', { claims: [approved.id] }, morgan)
    assert.equal(batch.total_minor, 3140)
    await h.post(`batches/${batch.id}/approve`, { version: batch.version, expectedTotal: 3140 }, jordan)
    const { text: reimbursements } = await h.send(`/api/coaster/batches/${batch.id}/reimbursements.csv`, undefined, jordan)
    const { text: accounting } = await h.send(`/api/coaster/batches/${batch.id}/accounting.csv`, undefined, jordan)
    for (const csv of [reimbursements, accounting]) {
      assert.equal(csv.trim().split('\r\n').length, 2)
      assert.match(csv, /"31\.40"/)
      assert.doesNotMatch(csv, /"48\.20"/)
    }

    const unreceipted = sourceAfter.items.find(i => !i.receipt_id)
    assert.ok(unreceipted)
    const otherTrip = await h.post('claims', { title: 'Other client trip' }, sam)
    await h.post(path, {
      item: unreceipted.id, version: sourceAfter.claim.version, target: otherTrip.id, targetVersion: otherTrip.version,
    }, sam)
    const undo = await h.post(`statements/${imported.file}/undo`, {}, morgan)
    assert.ok(undo.kept.some(row => row.charge === unreceipted.card_charge_id && row.reason === 'it was moved to another claim'))
    assert.equal((await h.get(`claims/${otherTrip.id}`, sam)).items[0].id, unreceipted.id)
  } finally {
    await h.close()
  }
})
