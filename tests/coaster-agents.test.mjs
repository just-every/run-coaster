import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agency, harness, receipt } from './harness.mjs'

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
