import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { agency, harness, receipt } from './harness.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')

test('CLAIM-006 / DATA-001 finance sends approved billable expenses and originals once to a local Gauge receiver', async t => {
  const credential = randomUUID(), projectId = 'client-project-1'
  const expenses = new Map(), requests = []
  let loseConfirmation = true, receiverError
  // Independent HTTP contract receiver. A 503 after the second write models an ambiguous
  // delivery. The receiver atomically accepts each source id with its original bytes once.
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/coaster-expenses')
      assert.equal(request.method, 'POST')
      assert.ok(request.headers.authorization === `Bearer ${credential}`)
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const raw = Buffer.concat(chunks), entry = JSON.parse(raw), key = request.headers['idempotency-key']
      assert.equal(entry.sourceId, key)
      assert.equal(entry.projectId, projectId)
      assert.equal(entry.billable, true)
      assert.deepEqual(Object.keys(entry).sort(), [
        'amountMinor', 'billable', 'currency', 'date', 'description', 'merchant', 'projectId', 'receipt', 'salesTaxMinor', 'sourceId',
      ])
      const original = Buffer.from(entry.receipt.base64, 'base64'), digest = sha(original)
      assert.equal(entry.receipt.sha256, digest)
      assert.equal(entry.receipt.size, original.length)
      requests.push(key)
      const existing = expenses.get(key)
      if (existing) assert.equal(existing.requestHash, sha(raw))
      else expenses.set(key, {
        requestHash: sha(raw), original, entry,
        confirmation: { sourceId: key, projectId, expenseId: `expense-${expenses.size + 1}`, receiptSha256: digest },
      })
      if (loseConfirmation && expenses.size === 2) {
        loseConfirmation = false
        response.writeHead(503).end('simulated receipt acknowledgement loss')
      } else {
        response.writeHead(existing ? 200 : 201, { 'content-type': 'application/json' })
          .end(JSON.stringify(expenses.get(key).confirmation))
      }
    } catch (error) {
      receiverError = error
      response.writeHead(400).end()
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const endpoint = `http://127.0.0.1:${server.address().port}/coaster-expenses`
  const h = await harness({
    gaugeReceiver: endpoint,
    bindings: {
      GAUGE_HANDOFF_URL: endpoint,
      GAUGE_HANDOFF_TOKEN: credential,
      GAUGE_HANDOFF_PROJECTS: JSON.stringify([{ customer: 'Acme', project: 'Discovery', projectId }]),
    },
  })
  t.after(() => h.close())
  const team = await agency(h)
  const originals = await Promise.all(['uber', 'hotel', 'officeworks'].map(receipt))
  let claim = await h.post('claims', { title: 'Acme travel' }, team.sam)
  const path = `claims/${claim.id}/gauge`
  for (const [index, original] of originals.entries()) {
    const uploaded = await h.post(`claims/${claim.id}/receipts`, { version: claim.version, ...original }, team.sam)
    claim = await h.post(`claims/${claim.id}/items`, {
      version: uploaded.claim.version, kind: 'receipt', date: `2026-05-0${index + 1}`,
      merchant: ['Taxi', 'Hotel', 'Train'][index], amount: `${(index + 1) * 10}.00`, category: team.c.travel,
      billable: index < 2, customer: 'Acme', project: 'Discovery', receipt: uploaded.receipt,
    }, team.sam)
  }
  claim = await h.post(`claims/${claim.id}/submit`, { version: claim.version }, team.sam)
  await h.post(path, { version: claim.version }, team.morgan, 409)
  claim = await h.post(`claims/${claim.id}/decision`, {
    revision: claim.revision, version: claim.version, decision: 'approved', acknowledge: true,
  }, team.priya)
  const details = await h.get(`claims/${claim.id}`, team.sam)
  const [first, second] = details.revisions.at(-1).snapshot.items
  const keys = [first, second].map(item => `coaster-${item.id}`)
  const preview = await h.get(path, team.morgan)
  assert.deepEqual(preview.expenses.map(expense => [expense.id, expense.projectId, expense.status]), [
    [first.id, projectId, 'ready'], [second.id, projectId, 'ready'],
  ])
  await h.get(path, team.sam, 403)
  await h.post(path, { version: claim.version }, team.priya, 403)
  await h.post(path, { version: claim.version - 1 }, team.morgan, 409)
  const agent = await h.post('agent-keys', { label: 'Finance helper' }, team.morgan)
  assert.equal((await h.send(`/api/coaster/${path}`, { version: claim.version }, '', { authorization: `Bearer ${agent.token}` })).status, 401)
  assert.deepEqual(requests, [])

  const failed = await h.post(path, { version: claim.version }, team.morgan, 502)
  assert.match(failed.error, /HTTP 503/)
  assert.ifError(receiverError)
  const pending = await h.get(path, team.morgan)
  assert.deepEqual(pending.expenses.map(expense => expense.status), ['sent', 'failed'])
  assert.match(pending.expenses[1].error, /HTTP 503/)

  const confirmed = await h.post(path, { version: claim.version }, team.morgan)
  assert.ifError(receiverError)
  assert.deepEqual(confirmed.expenses.map(expense => [expense.status, expense.remoteId]), [['sent', 'expense-1'], ['sent', 'expense-2']])
  assert.deepEqual(await h.post(path, { version: claim.version }, team.morgan), confirmed)
  assert.deepEqual(requests, [keys[0], keys[1], keys[1]])
  assert.deepEqual([...expenses.keys()], keys)
  for (const [index, stored] of [...expenses.values()].entries()) {
    assert.deepEqual(stored.original, Buffer.from(originals[index].base64, 'base64'))
    assert.equal(stored.entry.receipt.name, originals[index].name)
    assert.equal(stored.confirmation.receiptSha256, [first, second][index].receipt.sha256)
    assert.equal(stored.entry.amountMinor, (index + 1) * 1000)
    assert.equal(stored.entry.currency, claim.currency)
  }
  const history = await h.get(`claims/${claim.id}`, team.morgan)
  assert.deepEqual(history.events.filter(event => event.action.startsWith('gauge-')).map(event => event.action),
    ['gauge-handoff-sent', 'gauge-handoff-failed', 'gauge-handoff-sent'])
  assert.ok(!JSON.stringify(confirmed).includes(credential))
})
