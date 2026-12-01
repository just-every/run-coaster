import { preservePolicy } from './journeys/specialized-policy.mjs'
// POLICY-001 public API journeys with native sessions and real D1/workerd.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agency, harness, receipt } from './harness.mjs'

async function withAgency(run) { const h = await harness(); try { await run(h, await agency(h)) } finally { await h.close() } }
async function claim(h, cookie, title, items) {
  let c = await h.post('claims', { title }, cookie)
  for (const item of items) c = await h.post(`claims/${c.id}/items`, { version: c.version, ...item }, cookie)
  return h.get(`claims/${c.id}`, cookie)
}
const submit = (h, cookie, d) => h.post(`claims/${d.claim.id}/submit`, { version: d.claim.version }, cookie)
const approve = (h, cookie, c, extra = {}) => h.post(`claims/${c.id}/decision`, { revision: c.revision, version: c.version, decision: 'approved', ...extra }, cookie)

test('POLICY-001 finance publishes versioned rules: a soft daily meal limit, a hard blocked merchant and a hard 90-day deadline fire naming their version, and a later version leaves older claims on theirs', async () => {
  await preservePolicy()
  await (() => withAgency(async (h, t) => {
  await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'AUD', timezone: 'Australia/Sydney', perDiem: '75.00', receiptThreshold: '500.00' })
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const ago = n => new Date(Date.parse(today + 'T00:00:00Z') - n * 86_400_000).toISOString().slice(0, 10)
  const meal = (date, merchant, amount, explanation) => ({ kind: 'receipt', date, merchant, amount, allocations: [{ category: t.c.meals }], ...(explanation ? { explanation } : {}) })
  const baseline = (await h.get('policy', t.morgan)).versions[0].version
  const v1 = { rules: [{ kind: 'daily-limit', category: t.c.meals, limit: '75.00' }, { kind: 'blocked-merchant', merchant: 'Lucky Star Casino', hard: true }, { kind: 'deadline', days: 90, hard: true }] }
  await h.post('policy', v1, t.sam, 403)
  await h.post('policy', { ...v1, effectiveFrom: ago(1) }, t.morgan, 400)
  assert.deepEqual((await h.post('policy', v1, t.morgan)).versions.filter(v => v.version > baseline).map(v => [v.version, v.effective_from, v.rules.length]), [[baseline + 1, today, 3]])
  // Two dinners on one day go over the daily limit: a soft rule, so each is explained and the approver acknowledges v1.
  const first = await claim(h, t.sam, 'Client dinners', [meal(ago(3), 'Bistro One', '50.00'), meal(ago(3), 'Late Bar', '40.00')])
  assert.deepEqual(first.exceptions.filter(e => e.policy).map(e => [e.code, e.policy, e.hard, e.message]), [0, 1].map(() => ['over-daily-limit', baseline + 1, false, `Meals on ${ago(3)} totals AUD 90.00, over the daily limit of AUD 75.00 (policy v${baseline + 1})`]))
  await h.post(`claims/${first.claim.id}/submit`, { version: first.claim.version }, t.sam, 409)
  let c = first.claim
  for (const item of first.items) c = await h.post(`claims/${c.id}/items`, { version: c.version, item: item.id, ...meal(item.spent_on, item.merchant, (item.amount_minor / 100).toFixed(2), 'Client dinner, then drinks with the client') }, t.sam)
  const sent = await submit(h, t.sam, await h.get(`claims/${c.id}`, t.sam))
  await approve(h, t.priya, sent, { acknowledge: true })
  // Hard rules stop the submission: a blocked merchant however it is written, and an expense older than 90 days.
  const casino = await claim(h, t.sam, 'Night out', [meal(ago(2), '  lucky star   CASINO ', '30.00')])
  assert.match((await h.post(`claims/${casino.claim.id}/submit`, { version: casino.claim.version }, t.sam, 409)).error, new RegExp(`hard policy rule and cannot be submitted: lucky star +CASINO is a blocked merchant \\(policy v${baseline + 1}\\)`))
  const late = await claim(h, t.sam, 'Old ferry', [{ kind: 'receipt', date: ago(91), merchant: 'Ferry', amount: '12.00', allocations: [{ category: t.c.travel }] }])
  assert.match((await h.post(`claims/${late.claim.id}/submit`, { version: late.claim.version }, t.sam, 409)).error, new RegExp(`Spent on ${ago(91)}, more than 90 days before submission \\(policy v${baseline + 1}\\)`))
  await submit(h, t.sam, await claim(h, t.sam, 'Ferry in time', [{ kind: 'receipt', date: ago(90), merchant: 'Ferry back', amount: '12.00', allocations: [{ category: t.c.travel }] }]))
  // Version 2 raises the daily limit; a version dated later waits for its day. New claims use v2, the first keeps v1.
  assert.deepEqual((await h.post('policy', { rules: [{ kind: 'daily-limit', category: t.c.meals, limit: '100.00' }] }, t.jordan)).versions.slice(0, 2).map(v => v.version), [baseline + 2, baseline + 1])
  await h.post('policy', { effectiveFrom: new Date(Date.parse(today + 'T00:00:00Z') + 5 * 86_400_000).toISOString().slice(0, 10), rules: [{ kind: 'blocked-merchant', merchant: 'Cafe Two', hard: true }] }, t.morgan)
  const second = await claim(h, t.sam, 'More dinners', [meal(ago(1), 'Cafe Two', '50.00'), meal(ago(1), 'Wine Bar', '40.00')])
  assert.deepEqual(second.exceptions, [], 'v2 allows $90 a day and v3 is not in effect yet')
  await submit(h, t.sam, second)
  const kept = await h.get(`claims/${first.claim.id}`, t.priya)
  assert.deepEqual([kept.exceptions.map(e => e.policy), kept.decisions.at(-1).exceptions.map(e => e.policy)], [[baseline + 1, baseline + 1], [baseline + 1, baseline + 1]], 'the approved claim keeps the version it was decided under')
  assert.deepEqual((await h.get('policy', t.morgan)).versions.filter(v => v.version > baseline).map(v => [v.version - baseline, v.rules.map(r => r.kind)]), [[3, ['blocked-merchant']], [2, ['daily-limit']], [1, ['daily-limit', 'blocked-merchant', 'deadline']]])
  await assert.rejects(h.db.prepare('UPDATE c_policies SET rules=? WHERE version=1').bind('[]').run(), /permanent/, 'published versions never change')
}))()
})

test('POLICY-001 hotel caps replay by city before publication and preserve earlier approvals', () => withAgency(async (h, t) => {
  await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/Denver', receiptThreshold: '75.00', salesTaxAccount: '2200' })
  const hotel = (await h.post('settings/categories', { name: 'Lodging', accountCode: '6200', taxCode: 'TAX' })).id
  const date = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  const cap = (overrides = [], hard = false) => ({ kind: 'nightly-hotel-cap', limit: '175.00', overrides, hard })
  const defaultPolicy = { rules: [cap()] }
  const denver = { city: 'Denver', limit: '215.00' }
  const proposedRules = [cap([denver])], request = { proposedRules, minutesPerException: 4 }
  const { versions: [baseline] } = await h.post('policy', defaultPolicy, t.morgan)
  await h.post('policy', { rules: [cap([denver, { city: ' DENVER ', limit: '200.00' }])] }, t.morgan, 400)
  await h.post('policy/advice', { ...request, proposedRules: [cap(), cap([denver])] }, t.morgan, 400)
  await h.post('policy/advice', request, t.sam, 403)

  const folio = await receipt('hotel')
  const stay = async (merchant, lodging, extra = {}) => {
    const c = await h.post('claims', { title: merchant }, t.sam)
    const uploaded = await h.post(`claims/${c.id}/receipts`, {
      version: c.version, ...folio, base64: Buffer.concat([Buffer.from(folio.base64, 'base64'), Buffer.from(merchant)]).toString('base64'),
    }, t.sam)
    await h.post(`claims/${c.id}/items`, {
      version: uploaded.claim.version, kind: 'receipt', date, merchant, amount: '412.80', salesTax: '54.80',
      receipt: uploaded.receipt, allocations: [{ category: hotel }], lodging, ...extra,
    }, t.sam)
    return h.get(`claims/${c.id}`, t.sam)
  }
  const prior = []
  for (const [merchant, city] of [['Blake Street Hotel', 'dEnVeR'], ['Boise Hotel', 'Boise']]) {
    const draft = await stay(merchant, { city: `  ${city}  `, nightlyRate: '179.00' }, { explanation: 'Client meeting hotel' })
    assert.deepEqual(draft.items[0].lodging, { city, nightlyMinor: 17900 })
    assert.deepEqual(draft.exceptions.map(e => [e.code, e.policy, e.hard]), [['over-nightly-hotel-cap', baseline.version, false]])
    assert.match(draft.exceptions[0].message, /\$179\.00 a night, over the \$175\.00 nightly hotel cap/)
    const sent = await submit(h, t.sam, draft)
    await h.post(`claims/${sent.id}/decision`, { revision: sent.revision, version: sent.version, decision: 'approved' }, t.priya, 409)
    await approve(h, t.priya, sent, { acknowledge: true })
    const approved = await h.get(`claims/${sent.id}`, t.priya)
    assert.deepEqual(approved.revisions[0].snapshot.items[0].lodging, draft.items[0].lodging)
    prior.push(approved)
  }

  const policyBefore = await h.get('policy', t.morgan)
  const { preview } = await h.post('policy/advice', request, t.morgan)
  assert.deepEqual([preview.before, preview.after, preview.affected.map(c => c.id)], [2, 1, [prior[0].claim.id]])
  const [cleared] = preview.affected[0].expenses
  assert.deepEqual(cleared.lodging, { city: 'dEnVeR', nightlyMinor: 17900 })
  assert.deepEqual(cleared.before, prior[0].exceptions)
  assert.deepEqual(cleared.after, [])
  assert.deepEqual(await h.get('policy', t.morgan), policyBefore, 'replay does not publish')
  const adoption = { ...request, proposedRules: preview.rules, proposalToken: preview.proposalToken }
  await h.post('policy/advice/adopt', adoption, t.morgan, 403)
  const { policyVersion } = await h.post('policy/advice/adopt', adoption)
  assert.equal(policyVersion, baseline.version + 1)
  for (const before of prior) {
    const after = await h.get(`claims/${before.claim.id}`, t.priya)
    assert.deepEqual(after.revisions, before.revisions)
    assert.deepEqual(after.decisions, before.decisions)
    assert.deepEqual(after.exceptions, before.exceptions)
  }

  const nextDenver = await stay('Denver return', { city: 'DENVER', nightlyRate: '179.00' })
  assert.deepEqual(nextDenver.exceptions, [])
  await submit(h, t.sam, nextDenver)
  const nextBoise = await stay('Boise return', { city: 'Boise', nightlyRate: '179.00' })
  assert.deepEqual(nextBoise.exceptions.map(e => [e.code, e.policy]), [['over-nightly-hotel-cap', policyVersion]])
  await h.post(`claims/${nextBoise.claim.id}/submit`, { version: nextBoise.claim.version }, t.sam, 409)

  await h.post('policy', { rules: [cap([denver], true)] }, t.morgan)
  assert.deepEqual((await stay('On the cap', { city: 'Denver', nightlyRate: '215.00' })).exceptions, [])
  const foreign = await stay('A cent over', { city: 'Denver', nightlyRate: '200.00' }, { currency: 'CAD', manualRate: '1.07505' })
  assert.deepEqual(foreign.items[0].lodging, { city: 'Denver', nightlyMinor: 21501, originalNightlyMinor: 20000 })
  assert.match((await h.post(`claims/${foreign.claim.id}/submit`, { version: foreign.claim.version }, t.sam, 409)).error, /hard policy rule.*\$215\.01/)
  const unknown = await stay('Unconfirmed room')
  assert.deepEqual(unknown.exceptions.map(e => [e.code, e.hard]), [['missing-lodging-details', true]])
  await h.post(`claims/${unknown.claim.id}/submit`, { version: unknown.claim.version }, t.sam, 409)
}))
