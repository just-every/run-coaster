import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agency, harness } from './harness.mjs'

const priya = 'priya@harbourfinch.example'
const jordan = 'jordan@harbourfinch.example'
const morgan = 'morgan@harbourfinch.example'
const endpoint = '/api/coaster/approvals/email'
const day = 86_400_000
const number = claim => 'CL-' + String(claim.number).padStart(4, '0')
const input = (claim, extra = {}) => ({ revision: claim.revision, version: claim.version, decision: 'approved', acknowledge: true, ...extra })
const headers = link => ({ 'x-coaster-approval-link': link })

async function fixture(run) {
  const h = await harness()
  try {
    const t = await agency(h)
    await h.post('settings/reminders', { days: '1', quietFrom: '0', quietUntil: '0', escalateAfter: '' })
    await run(h, t)
  } finally {
    await h.close()
  }
}

async function submit(h, t, title) {
  let claim = await h.post('claims', { title }, t.sam)
  claim = await h.post(`claims/${claim.id}/items`, {
    version: claim.version, kind: 'receipt', date: '2026-06-17', merchant: title, amount: '130.00',
    allocations: [{ category: t.c.meals }], explanation: 'Dinner for the visiting client team',
  }, t.sam)
  return h.post(`claims/${claim.id}/submit`, { version: claim.version }, t.sam)
}

// The scheduled Worker mails through the real adapter into the harness's local captured outbox.
async function reminder(h, claim, recipient, start = Date.now()) {
  const find = () => h.messages.findLast(m => m.to.includes(recipient) && m.subject === `Reminder: Decide ${number(claim)}`)
  const date = new Date(start)
  date.setUTCHours(1, 17, 0, 0)
  const worker = await h.mf.getWorker()
  for (let i = 0; i < 7 && !find(); i++) {
    await worker.scheduled({ scheduledTime: date.getTime(), cron: '17 * * * *' })
    date.setUTCDate(date.getUTCDate() + 1)
  }
  const message = find()
  assert.ok(message, 'the approval reminder reached the assigned reviewer')
  const url = new URL(message.text.match(/https?:\/\/[^\s]+/)[0])
  assert.equal(url.origin, h.origin)
  assert.equal(url.pathname + url.search, '/app?review=email')
  assert.ok(message.html.includes(`href="${url.href}"`), 'the HTML reminder links to the same review')
  const link = url.hash.replace(/^#\/email-approval\//, '')
  assert.ok(link !== url.hash, 'the review credential stays in the URL fragment')
  return link
}

const detail = (h, t, claim) => h.get(`claims/${claim.id}`, t.sam)

test('APPROVE-003 email reminder shows the frozen claim and records one exact decision', () => fixture(async (h, t) => {
  const claim = await submit(h, t, 'Client dinner')
  const link = await reminder(h, claim, priya)
  const frozen = (await detail(h, t, claim)).revisions[0]
  assert.equal((await h.send(endpoint, undefined, '', headers(link))).status, 401)
  assert.equal((await h.send(endpoint, undefined, t.jordan, headers(link))).status, 403)
  assert.equal((await h.send(endpoint, input(claim), t.sam, headers(link))).status, 403)
  assert.equal((await h.send(endpoint, undefined, t.priya, headers(link.slice(0, -1)))).status, 403)
  assert.equal((await h.send(endpoint, input(claim), t.priya, { ...headers(link), origin: 'https://elsewhere.example' })).status, 403)

  const review = await h.send(endpoint, undefined, t.priya, headers(link))
  assert.equal(review.status, 200)
  assert.equal(review.headers.get('cache-control'), 'no-store')
  assert.deepEqual(review.value.claim, { id: claim.id, number: number(claim), employee: 'sam@harbourfinch.example',
    revision: claim.revision, version: claim.version, title: 'Client dinner', currency: 'AUD', total_minor: 13000 })
  assert.deepEqual(review.value.items, frozen.snapshot.items)
  assert.deepEqual(review.value.exceptions, frozen.snapshot.exceptions)
  assert.ok(review.value.exceptions.some(e => e.code === 'over-limit'))
  assert.equal((await h.send(endpoint, undefined, t.priya, headers(link))).status, 200, 'opening the link does not use it')
  assert.equal((await h.send(endpoint, input(claim, { acknowledge: false }), t.priya, headers(link))).status, 409)
  assert.equal((await h.send(endpoint, input(claim, { revision: claim.revision + 1 }), t.priya, headers(link))).status, 409)
  assert.equal((await h.send(endpoint, input(claim, { decision: 'returned' }), t.priya, headers(link))).status, 400)
  assert.equal((await detail(h, t, claim)).decisions.length, 0)

  const attempts = await Promise.all(Array.from({ length: 2 }, () => h.send(endpoint, input(claim, { channel: 'web' }), t.priya, headers(link))))
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409])
  assert.equal(attempts.find(r => r.status === 200).value.status, 'approved')
  assert.equal((await h.send(endpoint, undefined, t.priya, headers(link))).status, 409)
  assert.equal((await h.send(endpoint, input(claim), t.priya, headers(link))).status, 409)

  const saved = await detail(h, t, claim)
  assert.deepEqual(saved.decisions.map(d => [d.actor_email, d.revision, d.decision]), [[priya, claim.revision, 'approved']])
  assert.deepEqual(saved.events.filter(e => e.action === 'claim-approved').map(e => [e.actor_email, e.detail.revision, e.detail.channel]), [[priya, claim.revision, 'email']])
  const audit = (await h.get(`history?q=${number(claim)}`, t.morgan)).lines
  assert.deepEqual(audit.filter(e => e.action === 'claim-approved').map(e => [e.actor_email, e.detail.revision, e.channel]), [[priya, claim.revision, 'email']])
  assert.deepEqual(audit.filter(e => e.action === 'reminder-sent').map(e => e.channel), ['schedule'])
}))

test('APPROVE-003 expired, superseded and reassigned email reminders write no decision', () => fixture(async (h, t) => {
  const expired = await submit(h, t, 'Expired reminder')
  const expiredLink = await reminder(h, expired, priya, Date.now() - 21 * day)
  assert.equal((await h.send(endpoint, undefined, t.priya, headers(expiredLink))).status, 410)
  assert.equal((await h.send(endpoint, input(expired), t.priya, headers(expiredLink))).status, 410)
  assert.equal((await detail(h, t, expired)).decisions.length, 0)

  const stale = await submit(h, t, 'Superseded revision')
  const oldLink = await reminder(h, stale, priya)
  const returned = await h.post(`claims/${stale.id}/decision`, input(stale, { decision: 'returned', reason: 'Please confirm the explanation' }), t.priya)
  const resubmitted = await h.post(`claims/${stale.id}/submit`, { version: returned.version }, t.sam)
  assert.equal(resubmitted.revision, stale.revision + 1)
  assert.equal((await h.send(endpoint, undefined, t.priya, headers(oldLink))).status, 409)
  assert.equal((await h.send(endpoint, input(resubmitted), t.priya, headers(oldLink))).status, 409)
  assert.deepEqual((await detail(h, t, stale)).decisions.map(d => [d.revision, d.decision]), [[stale.revision, 'returned']])

  const reassigned = await submit(h, t, 'Reassigned approval')
  const assignedLink = await reminder(h, reassigned, priya)
  const moved = await h.post(`claims/${reassigned.id}/reassign`, { version: reassigned.version, approver: jordan })
  assert.equal((await h.send(endpoint, undefined, t.priya, headers(assignedLink))).status, 409)
  assert.equal((await h.send(endpoint, input(moved), t.priya, headers(assignedLink))).status, 409)
  assert.equal((await h.send(endpoint, input(moved), t.jordan, headers(assignedLink))).status, 403)
  const back = await h.post(`claims/${reassigned.id}/reassign`, { version: moved.version, approver: priya })
  assert.equal((await h.send(endpoint, input(back), t.priya, headers(assignedLink))).status, 409)
  assert.equal((await detail(h, t, reassigned)).decisions.length, 0)
}))

test('APPROVE-003 email decisions keep the assigned workflow step and its live role', () => fixture(async (h, t) => {
  await h.post('settings/approval-workflow', { version: 0, rules: [
    { label: 'Parallel exception review', condition: { kind: 'exception', value: '' }, stages: [[
      { kind: 'finance', email: morgan }, { kind: 'named', email: jordan },
    ]] },
  ] })
  const claim = await submit(h, t, 'Finance review')
  const managerLink = await reminder(h, claim, priya)
  const approvedStep = await h.send(endpoint, input(claim), t.priya, headers(managerLink))
  assert.equal(approvedStep.status, 200)
  assert.equal(approvedStep.value.status, 'submitted')
  assert.equal((await h.send(endpoint, input(claim), t.priya, headers(managerLink))).status, 409)
  const waiting = (await detail(h, t, claim)).claim
  const financeLink = await reminder(h, waiting, morgan, Date.now() + 7 * day)
  const secondLink = await reminder(h, waiting, jordan, Date.now() + 7 * day)
  assert.equal((await h.send(endpoint, undefined, t.priya, headers(financeLink))).status, 403)
  assert.equal((await h.send(endpoint, undefined, t.jordan, headers(secondLink))).status, 200)
  await h.post('settings/members', { email: morgan, name: 'Morgan', employee: true, approver: priya })
  assert.equal((await h.send(endpoint, undefined, t.morgan, headers(financeLink))).status, 403)
  assert.equal((await h.send(endpoint, input(waiting), t.morgan, headers(financeLink))).status, 403)
  await h.post('settings/members', { email: morgan, name: 'Morgan', employee: true, finance: true, approver: priya })
  assert.equal((await h.send(endpoint, input(waiting), t.morgan, headers(financeLink))).status, 200)
  assert.equal((await h.send(endpoint, undefined, t.morgan, headers(financeLink))).status, 409)
  assert.equal((await h.send(endpoint, input(waiting), t.jordan, headers(secondLink))).status, 409)
  const stillWaiting = await h.send(endpoint, undefined, t.jordan, headers(secondLink))
  assert.equal(stillWaiting.status, 200)
  assert.equal(stillWaiting.value.claim.revision, claim.revision)
  assert.equal(stillWaiting.value.claim.version, waiting.version + 1)
  const rejected = await h.send(endpoint, input(stillWaiting.value.claim, { decision: 'rejected', reason: 'Charge belongs on another claim' }), t.jordan, headers(secondLink))
  assert.equal(rejected.status, 200)
  assert.equal(rejected.value.status, 'rejected')
  const saved = await detail(h, t, claim)
  assert.deepEqual(saved.decisions.map(d => [d.actor_email, d.revision, d.decision_step, d.decision]), [
    [priya, claim.revision, 0, 'approved'], [morgan, claim.revision, 1, 'approved'], [jordan, claim.revision, 2, 'rejected'],
  ])
  assert.deepEqual(saved.events.filter(e => e.detail.channel === 'email').map(e => [e.detail.revision, e.detail.slot, e.action]), [
    [claim.revision, 0, 'claim-step-approved'], [claim.revision, 1, 'claim-step-approved'], [claim.revision, 2, 'claim-rejected'],
  ])
}))

test('APPROVE-003 an approval link is bound to its installation even for the same reviewer', () => fixture(async (h, t) => {
  const claim = await submit(h, t, 'Client dinner at the first company')
  const link = await reminder(h, claim, priya)
  await fixture(async (other, people) => {
    const otherClaim = await submit(other, people, 'Client dinner at the second company')
    assert.notEqual(other.origin, h.origin)
    for (const body of [undefined, input(claim)]) {
      const result = await other.send(endpoint, body, people.priya, headers(link))
      assert.equal(result.status, 403)
      assert.equal(result.value.error, 'This approval link is invalid for your account')
    }
    assert.equal((await detail(other, people, otherClaim)).decisions.length, 0)
  })
  assert.equal((await detail(h, t, claim)).decisions.length, 0)
}))
