import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agency, harness } from './harness.mjs'
import { deliverMail, receiptAddress, receiptMail } from './fixtures/receipt-email.mjs'

const sam = 'sam@harbourfinch.example'
const alex = 'alex@harbourfinch.example'

function confirmation({ subject = 'Fwd: Your trip is confirmed', reference = 'TP-1842', start = '2026-10-06' } = {}) {
  return receiptMail({ subject, html: `<p>From: Perk &lt;bookings@perk.com&gt;</p>
    <h1>Trip confirmed</h1><table>
    <tr><th>Trip ID</th><td>${reference}</td></tr>
    <tr><th>Destination</th><td>Denver, CO</td></tr>
    <tr><th>Trip start date</th><td>${start}</td></tr>
    <tr><th>Trip end date</th><td>2026-10-08</td></tr>
    </table>` })
}

async function importStatement(h, t, last4, employee, lines) {
  const issuer = 'Synthetic Travel Card'
  await h.post('statements/cards', { issuer, last4, employee })
  const statement = {
    format: 'csv', name: `travel-${last4}.csv`, issuer, category: t.c.travel,
    content: ['Posted,Transaction,Merchant,Amount,Id', ...lines].join('\n'),
    mapping: { dateFormat: 'YYYY-MM-DD', sign: 'purchases-positive', postedDate: 'Posted', transactionDate: 'Transaction',
      description: 'Merchant', amount: 'Amount', transactionId: 'Id', wholeFileLast4: last4 },
  }
  const preview = await h.post('statements/preview', statement, t.morgan)
  return h.post('statements/commit', { ...statement, fingerprint: preview.fingerprint }, t.morgan)
}

test('INTEG-001 a forwarded TravelPerk confirmation opens one private Denver trip with matching statement expenses and GSA meals', async () => {
  const h = await harness()
  try {
    const t = await agency(h)
    await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/Denver', perDiem: '75.00', receiptThreshold: '' })
    await h.post('settings/receipt-email', { address: receiptAddress, consent: true })
    await h.post('delegates', { delegate: alex, level: 'full' }, t.sam)
    const proposals = async (cookie = t.sam) => (await h.get('state', cookie)).proposals.filter(p => p.payload.preparation === 'travelperk')
    const requestsBefore = h.outbound.length

    await deliverMail(h, confirmation({ reference: 'TP-FOREIGN' }), 'unknown@example.test')
    await deliverMail(h, confirmation({ reference: 'TP-INVALID', start: '2026-13-06' }))
    assert.deepEqual(await proposals(), [])

    const original = confirmation()
    const reforward = confirmation({ subject: 'FW: Fwd: Your trip is confirmed', reference: 'tp-1842' })
    await Promise.all([deliverMail(h, original), deliverMail(h, reforward)])
    await deliverMail(h, original)
    const [proposal] = await proposals()
    assert.equal((await proposals()).length, 1)
    assert.deepEqual([proposal.payload.from, proposal.payload.to, proposal.payload.destination], ['2026-10-06', '2026-10-08', 'Denver, CO'])
    assert.equal(proposal.status, 'proposed')
    assert.equal((await h.get('state', t.sam)).claims.length, 0)
    assert.deepEqual(proposal.payload.cardExpenses, [])
    assert.match(proposal.payload.perDiem.location, /^Denver \/ Aurora/)
    assert.deepEqual(proposal.payload.perDiem.days.map(d => [d.date, d.mieRateMinor, d.mieMinor]), [
      ['2026-10-06', 9200, 6900], ['2026-10-07', 9200, 9200], ['2026-10-08', 9200, 6900],
    ])
    assert.equal(proposal.payload.perDiem.totalMinor, 23000)
    assert.deepEqual(await proposals(t.alex), [])
    assert.deepEqual(await proposals(t.morgan), [])
    const actingFor = { 'x-coaster-acting-for': sam }
    assert.equal((await h.send('/api/coaster/state', undefined, t.alex, actingFor)).value.proposals.length, 0)
    assert.equal((await h.send(`/api/coaster/proposals/${proposal.id}/decline`, {}, t.alex, actingFor)).status, 403)
    await h.post(`proposals/${proposal.id}/accept`, {}, t.alex, 403)
    const raw = await h.mf.dispatchFetch(`${h.origin}/api/coaster/receipt-inbox/${proposal.payload.sourceReceipt}/source`, { headers: { cookie: t.sam } })
    assert.equal(raw.status, 200)
    const retained = Buffer.from(await raw.arrayBuffer())
    assert.ok(original.equals(retained) || reforward.equals(retained))

    const source = await importStatement(h, t, '1842', sam, [
      '2026-10-09,2026-10-06,Denver Hotel,128.00,hotel',
      '2026-10-08,2026-10-08,Train Denver,12.40,train',
      '2026-10-07,2026-10-07,Office Supplies,52.00,office',
      '2026-10-07,2026-10-07,Denverton Cafe,13.00,wrong-city',
      '2026-10-09,2026-10-09,Denver Cab,21.30,late',
    ])
    await importStatement(h, t, '1843', alex, ['2026-10-07,2026-10-07,Denver Cafe,24.00,other'])
    const expected = [
      ['2026-10-06', 'Denver Hotel', 12800, `/app#/claims/${source.claims[0]}`],
      ['2026-10-08', 'Train Denver', 1240, `/app#/claims/${source.claims[0]}`],
    ]
    const lines = expenses => expenses.map(i => [i.date, i.merchant, i.amountMinor, i.citation])
    assert.deepEqual(lines((await proposals())[0].payload.cardExpenses), expected)

    const accepted = await h.post(`proposals/${proposal.id}/accept`, {}, t.sam)
    const draft = await h.get(`claims/${accepted.claim.id}`, t.sam)
    assert.deepEqual([draft.claim.status, draft.claim.total_minor, draft.revisions.length], ['draft', 23000, 0])
    assert.deepEqual(draft.items.map(i => [i.kind, i.amount_minor, i.allocations[0].category_id]), [['per_diem', 23000, t.c.travel]])
    assert.deepEqual(lines(draft.trip.cardExpenses), expected)
    assert.equal((await h.get(`claims/${source.claims[0]}`, t.sam)).items.length, 5)

    await deliverMail(h, confirmation({ subject: 'Fwd: Fwd: Your trip is confirmed' }))
    await h.post(`proposals/${proposal.id}/accept`, {}, t.sam, 409)
    assert.deepEqual((await proposals()).map(p => [p.id, p.status]), [[proposal.id, 'accepted']])
    assert.deepEqual((await h.get('state', t.sam)).claims.filter(c => c.prepared_by === 'TravelPerk trip').map(c => c.id), [draft.claim.id])
    assert.equal(h.outbound.length, requestsBefore)
  } finally { await h.close() }
})
