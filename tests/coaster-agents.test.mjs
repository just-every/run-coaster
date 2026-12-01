import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agency, harness, receipt } from './harness.mjs'
import { validateCaptureArchive } from '../scripts/installer/capture-archive.mjs'

async function fixture(run, options = {}) { const h = await harness(options); try { await run(h, await agency(h)) } finally { await h.close() } }
async function draft(h, t, title, date = '2026-05-10') {
  let c = await h.post('claims', { title }, t.sam)
  const file = await receipt('bistro'); file.base64 = Buffer.concat([Buffer.from(file.base64,'base64'),Buffer.from(title)]).toString('base64')
  const upload = await h.post(`claims/${c.id}/receipts`, { version: c.version, ...file }, t.sam)
  c = await h.post(`claims/${c.id}/items`, { version: upload.claim.version, kind: 'receipt', date, merchant: title, amount: '40.00', allocations: [{ category: t.c.meals }], receipt: upload.receipt }, t.sam)
  return c
}

test('Expense preparation cites coding receipt and submission issues while keeping every financial decision human', () => fixture(async(h,t)=>{
  const c=await draft(h,t,'Close native expense'), messagesBefore=h.messages.length
  await h.post(`${['preparations','expenses'].join('/')}/${c.id}`,{},t.alex,404)
  await h.post(['coding','automatic','rules'].join('/'),{version:(await h.get(['coding','automatic','rules'].join('/'),t.morgan)).version,scope:'finance',merchant:'Close native expense',coding:{category:t.c.office}},t.morgan)
  const p=await h.post(`${['preparations','expenses'].join('/')}/${c.id}`,{},t.sam)
  assert.equal(p.payload.checklist[0].coding[0].category_name,'Meals')
  assert.equal(p.payload.checklist[0].proposedCoding.fields.category,t.c.office)
  assert.equal(p.payload.checklist[0].proposedCoding.evidence[0].source,'merchant-rule')
  assert.ok(p.payload.checklist[0].receipt.sha256)
  assert.equal(p.payload.checklist[0].citation,`/app#/claims/${c.id}`)
  const key=await h.post('agent-keys',{label:'synthetic-coaster-8002'},t.sam)
  assert.equal((await h.send(`/api/coaster/preparations/expenses/${c.id}`,{},'',{authorization:`Bearer ${key.token}`})).status,401)
  assert.equal((await h.send(`/api/coaster/agent/proposals/${p.id}`,undefined,'',{authorization:`Bearer ${key.token}`})).status,404)
  const accepted=await h.post(`proposals/${p.id}/accept`,{},t.sam)
  assert.equal(accepted.claim.status,'draft')
  assert.equal((await h.get(`claims/${c.id}`,t.sam)).claim.version,c.version)
  assert.equal(h.messages.length,messagesBefore,'no outbound chase is sent')
  let disputed=await h.post('claims',{title:'Disputed coding'},t.sam)
  disputed=await h.post(`claims/${disputed.id}/items`,{version:disputed.version,kind:'receipt',date:'2026-05-12',merchant:'Close native expense',amount:'12.00',explanation:'Missing receipt to review'},t.sam)
  const advice=(await h.get(`claims/${disputed.id}`,t.sam)).items[0].codingSuggestions[0]
  assert.ok(advice)
  await h.post(`${['coding','automatic','suggestions'].join('/')}/${advice.id}/decision`,{claimVersion:disputed.version,action:'override',values:{category:t.c.meals}},t.sam)
  const stopped=await h.post(`${['preparations','expenses'].join('/')}/${disputed.id}`,{},t.sam)
  assert.equal(stopped.payload.stopped,true)
  await h.post(`proposals/${stopped.id}/accept`,{},t.sam,409)
  const rules=await h.get(['coding','automatic','rules'].join('/'),t.morgan), rule=rules.rules.find(r=>r.merchant==='Close native expense')
  await h.post(['coding','automatic','rules'].join('/'),{version:rules.version,id:rule.id,scope:'finance',merchant:rule.merchant,coding:{category:t.c.meals}},t.morgan)
  const resolved=await h.post(`${['preparations','expenses'].join('/')}/${disputed.id}`,{},t.sam)
  assert.equal(resolved.payload.stopped,false)
  await h.post(`proposals/${resolved.id}/accept`,{},t.sam)
  const old=await h.post(`${['preparations','expenses'].join('/')}/${c.id}`,{},t.sam)
  await h.post(`claims/${c.id}/title`,{version:c.version,title:'Changed coding review context'},t.sam)
  await h.post(`proposals/${old.id}/accept`,{},t.sam,409)
  assert.equal((await h.get(`claims/${c.id}`,t.sam)).claim.status,'draft')
}))

test('AGENT-009 assembles owned card spend and a published GSA allowance into one draft with the same evidence', () => fixture(async (h, t) => {
  const sam = 'sam@harbourfinch.example', alex = 'alex@harbourfinch.example', issuer = 'Synthetic trip card'
  await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/Denver' })
  await h.post('statements/cards', { issuer, last4: '8811', employee: sam })
  await h.post('statements/cards', { issuer, last4: '8822', employee: alex })
  const statement = {
    format: 'csv', name: 'denver-trip.csv', issuer, category: t.c.travel,
    content: `Posted,Purchased,Merchant,Amount,Card,Ref
2026-10-06,2026-10-05,Before trip,21.00,8811,previous
2026-10-07,2026-10-06,Denver Bistro,44.10,8811,bistro
2026-10-09,2026-10-08,Denver Taxi,28.00,8811,taxi
2026-10-09,2026-10-08,Denver Parking,10.50,8811,parking
2026-10-09,2026-10-09,After trip,31.00,8811,next
2026-10-07,2026-10-06,Other employee lunch,44.10,8822,other`,
    mapping: { dateFormat: 'YYYY-MM-DD', sign: 'purchases-positive', postedDate: 'Posted', transactionDate: 'Purchased', description: 'Merchant', amount: 'Amount', card: 'Card', transactionId: 'Ref' },
  }
  const preview = await h.post('statements/preview', statement, t.morgan)
  assert.deepEqual([preview.importable, preview.errors], [6, []])
  const imported = await h.post('statements/commit', { ...statement, fingerprint: preview.fingerprint }, t.morgan)
  const charges = (await h.get('statements', t.morgan)).charges
  const bistro = charges.find(c => c.descriptor === 'Denver Bistro'), taxi = charges.find(c => c.descriptor === 'Denver Taxi')
  const parking = charges.find(c => c.descriptor === 'Denver Parking'), beforeTrip = charges.find(c => c.descriptor === 'Before trip')
  const foreign = charges.find(c => c.descriptor === 'Other employee lunch')
  async function matchReceipt(fixture, name, merchant, date, total) {
    const bytes = Buffer.from((await receipt(fixture)).base64, 'base64'), form = new FormData()
    form.append('file', new Blob([bytes], { type: 'image/png' }), name)
    form.append('source', 'upload')
    const request = new Request(`${h.origin}/api/coaster/receipt-inbox`, { method: 'POST', headers: { origin: h.origin, cookie: t.sam }, body: form })
    const uploaded = await h.mf.dispatchFetch(request.url, { method: 'POST', headers: Object.fromEntries(request.headers), body: await request.arrayBuffer() })
    assert.equal(uploaded.status, 200)
    const original = (await uploaded.json()).receipt
    const { notice } = await h.get(`receipt-inbox/${original.id}/card-match-question`, t.sam)
    await h.post(`receipt-inbox/${original.id}/card-match`, { expectedSequence: original.lifecycleSequence,
      enabled: true, merchant, date, total, notice }, t.sam)
    return { original, bytes }
  }
  const scheduleMatching = (hour) => h.mf.getWorker().then(worker => worker.scheduled({
    scheduledTime: new Date(`2026-10-10T${hour}:17:00Z`), cron: '17 * * * *',
  }))
  const { original, bytes } = await matchReceipt('bistro', 'denver-bistro.png', 'Denver Bistro', '2026-10-06', '44.10')
  await scheduleMatching('01')
  const source = await h.get(`claims/${bistro.claim_id}`, t.sam)
  const matched = source.items.find(i => i.id === bistro.item_id)
  assert.equal(JSON.parse(matched.card_match_basis).basis, 'exact')
  const inbox = async () => (await h.get('receipt-inbox', t.sam)).receipts.find(r => r.id === original.id)
  const before = await inbox()
  const denver = (await h.get('per-diem/locations?method=gsa', t.sam)).locations.find(l => l.label.startsWith('Denver / Aurora ·'))
  const input = { from: '2026-10-06', to: '2026-10-08', destination: denver.id }
  assert.match((await h.post('preparations/trip', { ...input, from: '2026-10-08', to: '2026-10-06' }, t.sam, 400)).error, /ends before/)
  await h.post('preparations/trip', { ...input, from: '2026-10-10', to: '2026-10-12' }, t.sam, 409)
  await h.post('delegates', { delegate: alex, level: 'submit' }, t.sam)
  const outbound = h.outbound.length
  const claimsBefore = (await h.get('state', t.sam)).claims.length
  const proposal = await h.post('preparations/trip', input, t.sam)
  assert.equal(proposal.status, 'proposed')
  assert.deepEqual(proposal.payload.items.map(i => [i.id, i.chargeId, i.date, i.receipt?.id ?? null]), [bistro, taxi, parking].map(c =>
    [c.item_id, c.id, c.transaction_on, c.id === bistro.id ? matched.receipt_id : null]))
  assert.equal(proposal.payload.items[0].receipt.originalId, original.id)
  assert.equal(proposal.payload.allowance.amount_minor, 23000)
  assert.deepEqual(proposal.payload.allowance.per_diem.days.map(d => [d.date, d.travelPercent, d.totalMinor]), [
    ['2026-10-06', 75, 6900], ['2026-10-07', 100, 9200], ['2026-10-08', 75, 6900],
  ])
  assert.equal((await h.get('state', t.sam)).claims.length, claimsBefore)
  assert.equal((await h.get(`claims/${bistro.claim_id}`, t.sam)).claim.version, source.claim.version)
  await h.post(`proposals/${proposal.id}/accept`, {}, t.alex, 403)
  const actingFor = { 'x-coaster-acting-for': sam }
  const delegated = await h.send('/api/coaster/state', undefined, t.alex, actingFor)
  assert.equal(delegated.status, 200)
  assert.ok(delegated.value.proposals.every(p => p.id !== proposal.id))
  for (const path of ['preparations/trip', `proposals/${proposal.id}/accept`, `proposals/${proposal.id}/decline`]) {
    assert.equal((await h.send(`/api/coaster/${path}`, input, t.alex, actingFor)).status, 403)
  }
  const competing = await h.post('preparations/trip', input, t.sam)
  const attempts = await Promise.all(Array.from({ length: 2 }, () => h.send(`/api/coaster/proposals/${proposal.id}/accept`, {}, t.sam)))
  assert.deepEqual(attempts.map(a => a.status).sort(), [200, 409])
  const { claim } = attempts.find(a => a.status === 200).value
  await h.post(`proposals/${competing.id}/accept`, {}, t.sam, 409)
  await h.post('preparations/trip', input, t.sam, 409)
  assert.deepEqual([claim.status, claim.revision, claim.total_minor, claim.prepared_by], ['draft', 0, 23000, 'Trip preparation agent'])
  const detail = await h.get(`claims/${claim.id}`, t.sam)
  assert.deepEqual(detail.items.slice(0, 3).map(i => [i.id, i.card_charge_id, i.receipt_id]), [bistro, taxi, parking].map(c =>
    [c.item_id, c.id, c.id === bistro.id ? matched.receipt_id : null]))
  assert.deepEqual(detail.items[0].card_match_basis, matched.card_match_basis)
  assert.deepEqual(detail.items[3].per_diem, proposal.payload.allowance.per_diem)
  assert.deepEqual(detail.receipts.map(r => [r.id, r.sha256]), [[matched.receipt_id, matched.receipt_sha256]])
  const download = await h.mf.dispatchFetch(`${h.origin}/api/coaster/receipts/${matched.receipt_id}`, { headers: { cookie: t.sam } })
  assert.equal(download.status, 200)
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes)
  const attached = await inbox()
  assert.equal(attached.attachment.claimId, claim.id)
  assert.equal(attached.attachment.itemId, bistro.item_id)
  assert.equal(attached.lifecycleSequence, before.lifecycleSequence)
  assert.deepEqual((await h.get(`claims/${bistro.claim_id}`, t.sam)).items.map(i => i.merchant), ['Before trip', 'After trip'])
  assert.deepEqual((await h.get(`claims/${foreign.claim_id}`, t.alex)).items.map(i => i.card_charge_id), [foreign.id])
  assert.equal((await h.get('state', t.sam)).claims.length, claimsBefore + 1)
  const undo = await h.post(`statements/${imported.file}/undo`, {}, t.morgan)
  assert.ok(undo.kept.some(c => c.charge === parking.id && c.reason === 'it was grouped into a trip'))
  assert.ok(!(await h.get('statements', t.morgan)).charges.some(c => c.id === beforeTrip.id))
  const late = await matchReceipt('uber', 'denver-taxi.png', 'Denver Taxi', '2026-10-08', '28.00')
  const lateQuestion = await h.get(`receipt-inbox/${late.original.id}/card-match-question`, t.sam)
  assert.deepEqual(lateQuestion.candidates.map(c => [c.chargeId, c.claimId, c.itemId]), [[taxi.id, claim.id, taxi.item_id]])
  await scheduleMatching('02')
  const lateMatch = (await h.get(`claims/${claim.id}`, t.sam)).items.find(i => i.id === taxi.item_id)
  assert.ok(lateMatch.receipt_id)
  assert.equal(JSON.parse(lateMatch.card_match_basis).basis, 'exact')
  assert.equal((await h.get('receipt-inbox', t.sam)).receipts.find(r => r.id === late.original.id).attachment.claimId, claim.id)
  assert.equal(h.outbound.length, outbound)
  const read = async table => (await h.db.prepare(`SELECT * FROM ${table}`).all()).results
  const manifest = { objects: (await read('c_capture_receipts')).map(stored => ({
    bucket: 'COASTER_RECEIPTS', key: stored.object_key, size: stored.size, sha256: stored.sha256, httpMetadata: { contentType: stored.media_type },
  })) }
  await validateCaptureArchive(read, manifest)
  await assert.rejects(validateCaptureArchive(async table => (await read(table)).map(row => {
    if (table !== 'c_proposals' || row.id !== proposal.id) return row
    const payload = JSON.parse(row.payload)
    payload.items[0].chargeId = taxi.id
    return { ...row, payload: JSON.stringify(payload) }
  }), manifest), /coaster_capture_match_basis/)
}))

test('A native trip cannot silently change the currency and amounts that the employee reviewed', () => fixture(async (h, t) => {
  const { locations } = await h.get('per-diem/locations?method=gsa', t.sam)
  const location = locations.find(l => /^Denver \/ Aurora ·/.test(l.label))
  const trip = { locationId: location.id, from: '2026-10-06', to: '2026-10-08', allowanceCategory: t.c.meals }
  const receipts = [{ date: trip.from, merchant: 'Denver rail', category: t.c.travel, amount: '12.00', receipt: await receipt('bistro') }]
  const { proposal } = await h.post('conversation', { trip, receipts, manualRate: '1.50' }, t.sam)
  assert.equal(proposal.payload.currency, 'AUD')
  assert.deepEqual(proposal.payload.items.map(i => i.amountMinor), [1200, 34500])
  await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/Denver' })
  await h.post(`proposals/${proposal.id}/accept`, {}, t.sam, 409)
  const state = await h.get('state', t.sam)
  assert.equal(state.claims.length, 0)
  assert.equal(state.proposals.find(p => p.id === proposal.id).status, 'proposed')
  const revised = await h.post('conversation', { trip, receipts }, t.sam)
  const { claim } = await h.post(`proposals/${revised.proposal.id}/accept`, {}, t.sam)
  assert.equal(claim.currency, 'USD')
  assert.equal(claim.total_minor, 24200)
}))

test('The monthly budget answer changes month at the business timezone boundary', async () => {
  for (const [instant, month, actual, remaining] of [
    ['2027-07-01T05:59:59Z', '2027-06', 15000, 35000],
    ['2027-07-01T06:00:00Z', '2027-07', 0, 50000],
  ]) await fixture(async (h, t) => {
    await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/Denver', perDiem: '75.00' })
    await h.post('budgets', { name: 'Travel', scope: 'category', scopeKey: t.c.travel, period: 'monthly', amount: '500.00', owner: 'priya@harbourfinch.example' }, t.morgan)
    let claim = await h.post('claims', { title: 'June trip' }, t.sam)
    claim = await h.post(`claims/${claim.id}/items`, { version: claim.version, kind: 'per_diem', date: '2027-06-10', days: 2, category: t.c.travel }, t.sam)
    await h.post(`claims/${claim.id}/submit`, { version: claim.version }, t.sam)
    const answer = await h.post('conversation', { message: 'How much of the Travel budget is left this month?' }, t.priya)
    assert.equal(answer.month, month)
    const values = b => [b.budgetMinor, b.actualMinor, b.remainingMinor]
    assert.deepEqual(values(answer.budgets[0]), [50000, actual, remaining])
    assert.deepEqual(values((await h.get(`budgets?day=${month}-01`, t.priya))[0]), [50000, actual, remaining])
  }, { clock: Date.parse(instant) })
})
