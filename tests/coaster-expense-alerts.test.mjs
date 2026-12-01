import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agency, harness } from './harness.mjs'
import { validateExpenseAlertArchive } from '../scripts/installer/expense-alert-archive.mjs'

function testWeek() {
  // D1 checks session expiry on its real clock. Use a future Monday and
  // the following days with standard US time and no federal holidays.
  const year = new Date().getUTCFullYear() + 1
  const mondayDate = 8 + (8 - new Date(Date.UTC(year, 0, 8)).getUTCDay()) % 7
  const january = day => `${year}-01-${String(day).padStart(2, '0')}`
  return { purchase: january(2), monday: january(mondayDate), tuesday: january(mondayDate + 1), wednesday: january(mondayDate + 2) }
}

test('NOTIFY-001 personal email follows routed recipients, local quiet hours and a daily digest across hourly replay', async () => {
  const { purchase, monday, tuesday } = testWeek()
  const h = await harness({ clock: Date.parse(monday + 'T12:00:00Z') })
  try {
    const t = await agency(h)
    const path = 'settings/expense-alerts'
    const sam = 'sam@harbourfinch.example', priya = 'priya@harbourfinch.example'
    const defaults = (await h.get('state', t.alex)).expenseAlerts
    assert.deepEqual(defaults, {
      submissions: 'off', decisions: 'off', reminders: 'immediate', timezone: 'Australia/Sydney',
      quietFrom: 20, quietUntil: 8, version: 0,
    })
    const employee = { ...defaults, decisions: 'digest', reminders: 'digest', timezone: 'America/New_York', quietUntil: 10 }
    const reviewer = { ...defaults, submissions: 'immediate', timezone: 'America/Los_Angeles', quietUntil: 9 }
    await h.post(path, { ...employee, timezone: 'Imaginary/Zone' }, t.sam, 400)
    await h.post(path, { ...employee, quietUntil: 24 }, t.sam, 400)
    await h.post(path, employee, '', 401)
    await h.post(path, { ...employee, email: 'alex@harbourfinch.example' }, t.sam)
    await h.post(path, employee, t.sam, 409)
    assert.deepEqual((await h.get('state', t.sam)).expenseAlerts, { ...employee, version: 1 })
    assert.deepEqual((await h.get('state', t.alex)).expenseAlerts, defaults)
    const grant = await h.post('delegates', { delegate: 'alex@harbourfinch.example', level: 'full' }, t.sam)
    const actingFor = { 'x-coaster-acting-for': sam }
    assert.equal((await h.send('/api/coaster/state', undefined, t.alex, actingFor)).value.expenseAlerts, null)
    assert.equal((await h.send('/api/coaster/' + path, { ...employee, version: 1 }, t.alex, actingFor)).status, 403)
    await h.post(`delegates/${grant.id}/revoke`, {}, t.sam)
    await h.post(path, reviewer, t.priya)
    await h.post(path, reviewer, t.jordan)
    await h.post('settings/reminders', { days: '1', quietFrom: '20', quietUntil: '8', escalateAfter: '' })

    const submit = async (title, cookie = t.sam) => {
      const draft = await h.post('claims', { title }, cookie)
      const edited = await h.post(`claims/${draft.id}/items`, {
        version: draft.version, kind: 'mileage', date: purchase, merchant: title,
        distance: '10', allocations: [{ category: t.c.car }],
      }, cookie)
      return h.post(`claims/${draft.id}/submit`, { version: edited.version }, cookie)
    }
    const returnClaim = (claim, status = 200) => h.post(`claims/${claim.id}/decision`, {
      revision: claim.revision, version: claim.version, decision: 'returned', reason: 'Please verify the dates',
    }, t.priya, status)
    const tick = async (at, copies = 1) => {
      const before = h.messages.length
      const worker = await h.mf.getWorker()
      await Promise.all(Array.from({ length: copies }, () => worker.scheduled({ scheduledTime: new Date(at), cron: '17 * * * *' })))
      return h.messages.slice(before)
    }
    const number = claim => `CL-${String(claim.number).padStart(4, '0')}`
    const digest = 'Coaster daily expense digest'
    const checkMail = (messages, to, subjects) => {
      assert.deepEqual(messages.map(m => m.to), subjects.map(() => [to]))
      assert.deepEqual(messages.map(m => m.subject).sort(), [...subjects].sort())
    }

    const first = await submit('First trip')
    const second = await submit('Second trip')
    const pending = await submit('Still pending')
    const resolvedLater = await submit('Resolved during quiet hours', t.alex)
    await returnClaim(first)
    await returnClaim(first, 409)
    await returnClaim(second)
    assert.deepEqual(await tick(monday + 'T13:17:00Z'), [], 'no digest before 09:00 New York time')
    assert.deepEqual(await tick(monday + 'T14:17:00Z'), [], 'quiet hours defer the digest past 09:00')
    const decisions = await tick(monday + 'T15:17:00Z', 2)
    checkMail(decisions, sam, [digest])
    assert.deepEqual([...decisions[0].text.matchAll(/Claim returned: (CL-\d+)/g)].map(match => match[1]), [number(first), number(second)])
    for (const claim of [first, second]) assert.ok(decisions[0].text.includes(`/app#/claims/${claim.id}`))
    assert.deepEqual(await tick(monday + 'T16:17:00Z'), [], 'the reviewer is still in Los Angeles quiet hours')
    checkMail(await tick(monday + 'T17:17:00Z', 2), priya, [first, second, pending, resolvedLater].map(c => `Claim submitted: ${number(c)}`))
    assert.deepEqual(await tick(monday + 'T17:17:00Z'), [])

    assert.deepEqual(await tick(tuesday + 'T13:17:00Z'), [], 'reminders are due in Sydney but both recipients are quiet')
    await returnClaim(resolvedLater)
    assert.deepEqual(await tick(tuesday + 'T14:17:00Z'), [])
    const reminderDigest = await tick(tuesday + 'T15:17:00Z', 2)
    checkMail(reminderDigest, sam, [digest])
    for (const claim of [first, second]) assert.ok(reminderDigest[0].text.includes(`Submit ${number(claim)}`))
    assert.deepEqual(await tick(tuesday + 'T16:17:00Z'), [])
    checkMail(await tick(tuesday + 'T17:17:00Z', 2), priya, [`Reminder: Decide ${number(pending)}`])
    assert.deepEqual(await tick(tuesday + 'T17:17:00Z'), [], 'replay never sends a digest, decision or reminder twice')
    const attempts = h.outbound.filter(r => r.headers['idempotency-key']?.startsWith('expense-alert-'))
    assert.equal(attempts.length, 7)
    assert.equal(new Set(attempts.map(r => r.headers['idempotency-key'])).size, attempts.length)
    const accepted = (await h.db.prepare('SELECT status,provider_message_id FROM c_expense_alert_deliveries').all()).results
    assert.equal(accepted.length, attempts.length)
    assert.ok(accepted.every(d => d.status === 'accepted' && d.provider_message_id))
    const read = async table => (await h.db.prepare(`SELECT * FROM ${table}`).all()).results
    const [claims, revisions] = await Promise.all([read('c_claims'), read('c_revisions')])
    await validateExpenseAlertArchive(read, claims, revisions)
    const swapped = async table => {
      const rows = await read(table)
      if (table === 'c_expense_alerts') rows.find(a => a.kind === 'returned').member_id = rows.find(a => a.kind === 'submitted').member_id
      return rows
    }
    await assert.rejects(validateExpenseAlertArchive(swapped, claims, revisions), { code: 'coaster_expense_alerts' })
  } finally {
    await h.close()
  }
})

test('NOTIFY-001 revised and reassigned submissions reach the current reviewer, and a quiet backlog sends only the latest open reminder', async () => {
  const { purchase, monday, tuesday, wednesday } = testWeek()
  const h = await harness({ clock: Date.parse(monday + 'T12:00:00Z') })
  try {
    const t = await agency(h)
    const sam = 'sam@harbourfinch.example', priya = 'priya@harbourfinch.example', jordan = 'jordan@harbourfinch.example'
    await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'AUD', timezone: 'America/Chicago' })
    await h.post('settings/reminders', { days: '1,2', quietFrom: '20', quietUntil: '10', escalateAfter: '' })
    const defaults = (await h.get('state', t.sam)).expenseAlerts
    for (const reviewer of [t.priya, t.jordan]) {
      await h.post('settings/expense-alerts', { ...defaults, submissions: 'immediate', quietFrom: 0, quietUntil: 0 }, reviewer)
    }
    const draft = async title => {
      const claim = await h.post('claims', { title }, t.sam)
      return h.post(`claims/${claim.id}/items`, {
        version: claim.version, kind: 'mileage', date: purchase, merchant: title,
        distance: '10', allocations: [{ category: t.c.car }],
      }, t.sam)
    }
    const submit = claim => h.post(`claims/${claim.id}/submit`, { version: claim.version }, t.sam)
    const retract = claim => h.post(`claims/${claim.id}/retract`, { version: claim.version }, t.sam)
    const revision = await submit(await retract(await submit(await draft('Revised trip'))))
    const reassigned = await submit(await draft('Reassigned trip'))
    await h.post(`claims/${reassigned.id}/reassign`, { version: reassigned.version, approver: jordan })
    const retracted = await submit(await draft('Private again'))
    await h.post(`claims/${retracted.id}/comments`, { body: 'Is this the right total?', asks: priya }, t.sam)
    await retract(retracted)

    const worker = await h.mf.getWorker()
    const tick = async (at, copies = 1) => {
      const before = h.messages.length
      await Promise.all(Array.from({ length: copies }, () => worker.scheduled({ scheduledTime: new Date(at), cron: '17 * * * *' })))
      return h.messages.slice(before)
    }
    const number = claim => `CL-${String(claim.number).padStart(4, '0')}`
    const submissions = await tick(monday + 'T14:17:00Z', 2)
    assert.deepEqual(submissions.map(m => [m.to[0], m.subject]).sort(), [
      [jordan, `Claim submitted: ${number(reassigned)}`],
      [priya, `Claim submitted: ${number(revision)}`],
    ])
    const early = await tick(tuesday + 'T14:17:00Z')
    assert.ok(early.every(m => m.to[0] !== sam && !m.subject.includes(number(retracted))), 'quiet hours and lost claim access suppress the old mail')
    const stillEarly = await tick(wednesday + 'T14:17:00Z')
    assert.ok(stillEarly.every(m => m.to[0] !== sam && !m.subject.includes(number(retracted))))
    const reminders = await tick(wednesday + 'T16:17:00Z', 2)
    assert.deepEqual(reminders.map(m => [m.to, m.subject]), [[[sam], `Reminder: Submit ${number(retracted)}`]])
    assert.match(reminders[0].text, /2 business days/)
    assert.deepEqual(await tick(wednesday + 'T16:17:00Z'), [])

    const move = (version, approver) => h.post(`claims/${revision.id}/reassign`, { version, approver })
    const moved = await move(revision.version, jordan)
    const subject = `Claim submitted: ${number(revision)}`
    assert.deepEqual((await tick(wednesday + 'T17:17:00Z')).map(m => [m.to[0], m.subject]), [[jordan, subject]])
    await move(moved.version, priya)
    assert.deepEqual((await tick(wednesday + 'T18:17:00Z', 2)).map(m => [m.to[0], m.subject]), [[priya, subject]])
    assert.deepEqual(await tick(wednesday + 'T18:17:00Z'), [])
  } finally {
    await h.close()
  }
})
