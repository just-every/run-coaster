import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { validateMailArchive } from '../scripts/installer/mail-archive.mjs'
import { agency, harness } from './harness.mjs'
import { deliverMail, receiptAddress, receiptMail } from './fixtures/receipt-email.mjs'
import { confirmation, travelStatement } from './fixtures/travelperk.mjs'

const sam = 'sam@harbourfinch.example'
const alex = 'alex@harbourfinch.example'

async function importStatement(h, t, last4, employee, lines) {
  const statement = travelStatement(t.c.travel, last4, lines)
  await h.post('statements/cards', { issuer: statement.issuer, last4, employee })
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
    const inbox = async () => (await h.get('receipt-inbox', t.sam)).receipts
    const readOriginal = async (url, cookie = t.sam) => h.mf.dispatchFetch(h.origin + url, { headers: { cookie } })
    const requestsBefore = h.outbound.length

    await deliverMail(h, confirmation({ reference: 'TP-FOREIGN' }), 'unknown@example.test')
    await deliverMail(h, confirmation({ reference: 'TP-INVALID', start: '2026-13-06' }))
    await deliverMail(h, confirmation({ reference: 'TP-FAKE', sender: 'bookings@perk.com.example', subject: 'Fwd: TravelPerk confirmation' }))
    await deliverMail(h, confirmation({ reference: 'TP-CONFLICT',
      extra: '<tr><th>Trip dates</th><td>2026-10-07 to 2026-10-08</td></tr>' }))
    await deliverMail(h, confirmation({ reference: 'TP-AMBIGUOUS',
      extra: '<tr><th>Trip start date</th><td>2026-10-07</td></tr><tr><th>Trip dates</th><td>2026-10-06 to 2026-10-08</td></tr>' }))
    assert.deepEqual(await proposals(), [])
    assert.equal((await inbox()).length, 4, 'unrecognized confirmations remain ordinary inbox receipts')

    const original = confirmation()
    const attachment = await readFile('tests/fixtures/receipts/bistro.png')
    const reforward = confirmation({ subject: 'FW: Fwd: Your trip is confirmed', reference: 'tp-1842', attachment })
    await Promise.all([deliverMail(h, original), deliverMail(h, reforward)])
    await Promise.all([deliverMail(h, original), deliverMail(h, reforward)])
    const [proposal] = await proposals()
    assert.equal((await proposals()).length, 1)
    assert.deepEqual([proposal.payload.from, proposal.payload.to, proposal.payload.destination], ['2026-10-06', '2026-10-08', 'Denver, CO'])
    assert.equal(proposal.status, 'proposed')
    assert.equal((await h.get('state', t.sam)).claims.length, 0)
    assert.deepEqual(proposal.payload.cardExpenses, [])
    assert.equal(proposal.payload.prefillCategory, 'Travel')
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
    const receipts = await inbox()
    assert.equal(receipts.length, 7, 'both distinct messages and the new image are retained once')
    const photo = receipts.find(r => r.name === 'hotel.png')
    assert.ok(photo)
    assert.deepEqual(Buffer.from(await (await readOriginal(`/api/coaster/receipt-inbox/${photo.id}`)).arrayBuffer()), attachment)
    assert.deepEqual(Buffer.from(await (await readOriginal(photo.emailSource.sourceUrl)).arrayBuffer()), reforward)
    assert.equal((await h.db.prepare('SELECT origin FROM c_receipt_mail_sources WHERE receipt_id=?').bind(proposal.payload.sourceReceipt).first()).origin, 'body')
    const raw = await readOriginal(`/api/coaster/receipt-inbox/${proposal.payload.sourceReceipt}/source`)
    assert.equal(raw.status, 200)
    const retained = Buffer.from(await raw.arrayBuffer())
    assert.ok(original.equals(retained) || reforward.equals(retained))
    assert.equal((await readOriginal(`/api/coaster/receipt-inbox/${proposal.payload.sourceReceipt}/source`, t.alex)).status, 404)
    assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM c_events WHERE action='native-work-proposed'").first()).n, 1)
    const key = await h.post('agent-keys', { label: 'Synthetic personal agent' }, t.sam)
    const agent = { authorization: `Bearer ${key.token}` }
    assert.deepEqual((await h.send('/api/coaster/agent/context', undefined, '', agent)).value.proposals, [])
    assert.equal((await h.send(`/api/coaster/agent/proposals/${proposal.id}`, undefined, '', agent)).status, 404)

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
    assert.equal((await h.send(`/api/coaster/claims/${draft.claim.id}`, undefined, t.alex, actingFor)).value.trip, undefined)
    assert.equal((await h.get(`claims/${source.claims[0]}`, t.sam)).items.length, 5)

    await deliverMail(h, confirmation({ subject: 'Fwd: Fwd: Your trip is confirmed' }))
    await h.post(`proposals/${proposal.id}/accept`, {}, t.sam, 409)
    assert.deepEqual((await proposals()).map(p => [p.id, p.status]), [[proposal.id, 'accepted']])
    assert.deepEqual((await h.get('state', t.sam)).claims.filter(c => c.prepared_by === 'TravelPerk trip').map(c => c.id), [draft.claim.id])
    assert.equal(h.outbound.length, requestsBefore)

    await deliverMail(h, confirmation({ from: alex }), alex)
    assert.equal((await proposals(t.alex)).length, 1, 'another employee may independently forward the same Trip ID')
    await deliverMail(h, receiptMail({ subject: 'Fwd: Booking confirmation', html: `<p>From: TravelPerk &lt;trips@travelperk.com&gt;</p>
      <p>Trip ID: TP-RANGE</p><p>Destination: Denver, CO</p><p>Trip dates: 2026-10-06 to 2026-10-08</p>` }))
    const range = (await proposals()).find(p => p.status === 'proposed')
    assert.deepEqual([range.payload.from, range.payload.to], ['2026-10-06', '2026-10-08'])

    const read = async table => (await h.db.prepare(`SELECT * FROM ${table}`).all()).results
    const receiptsForArchive = await read('c_capture_receipts'), messages = await read('c_receipt_mail_messages')
    const bucket = await h.mf.getR2Bucket('COASTER_RECEIPTS')
    const objects = await Promise.all([...receiptsForArchive, ...messages].map(async row => {
      const bytes = Buffer.from(await (await bucket.get(row.object_key)).arrayBuffer())
      return { key: row.object_key, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    }))
    await validateMailArchive(read, objects, receiptsForArchive, messages)
    const archived = await read('c_proposals')
    const changed = archived.find(p => p.id === proposal.id)
    changed.payload = JSON.stringify({ ...JSON.parse(changed.payload), sourceReceipt: (await proposals(t.alex))[0].payload.sourceReceipt })
    await assert.rejects(validateMailArchive(table => table === 'c_proposals' ? archived : read(table), objects, receiptsForArchive, messages),
      error => error.code === 'coaster_travelperk_evidence')
  } finally { await h.close() }
})
