import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agency, harness, receipt } from './harness.mjs'

const root = 'accounting/pantry'
const origin = 'http://127.0.0.1:19876'
const api = '/api/pantry/integration/v1/'
const accounts = { meals: 'meals-expense', travel: 'travel-expense', card: 'card-liability', other: 'other-expense' }
const credential = 'synthetic-pantry-integration'
const cents = value => {
  const [units, minor] = value.split('.')
  return Number(units) * 100 + Number(minor)
}

// Contract fixture for the Pantry network boundary. A reply can be discarded
// only after the remote record and its idempotency key have both been stored.
function pantryEdge() {
  const records = { journals: [], documents: [] }, keys = new Map(), requests = []
  const lose = new Set(['journals', 'documents'])
  return { origin, records, requests, async fetch(request) {
    assert.equal(request.headers.get('authorization'), 'Bearer ' + credential)
    const path = new URL(request.url).pathname.slice(api.length)
    if (path === 'state') return Response.json({ accounts: Object.values(accounts).map(id => ({ id })) })
    assert.equal(request.method, 'POST')
    const key = request.headers.get('idempotency-key'), body = await request.text()
    assert.ok(key)
    requests.push({ path, key, body })
    if (keys.has(key)) {
      const previous = keys.get(key)
      assert.deepEqual({ path, body }, { path: previous.path, body: previous.body })
      return Response.json(previous.record)
    }
    const data = JSON.parse(body), record = { ...data, id: crypto.randomUUID() }
    if (path === 'journals') {
      assert.equal(data.post, true)
      const total = side => data.lines.reduce((sum, line) => sum + (line[side] ? cents(line[side]) : 0), 0)
      assert.equal(total('debit'), total('credit'))
    } else {
      assert.equal(path, 'documents')
      assert.equal(data.linkedKind, 'journal')
      assert.ok(records.journals.some(j => j.id === data.linkedId))
    }
    records[path].push(record)
    keys.set(key, { path, body, record })
    if (lose.delete(path)) return new Response(null, { status: 502 })
    return Response.json(record)
  } }
}

test('ACCT-003 final approval posts balanced company-card purchases and exact receipts once through both lost responses', async () => {
  const pantry = pantryEdge(), h = await harness({ pantryEdge: pantry })
  try {
    const t = await agency(h)
    const card = await h.post('statements/cards', { issuer: 'Company test card', last4: '1111', employee: 'sam@harbourfinch.example' })
    const input = {
      format: 'csv', name: 'pantry-card.csv', issuer: 'Company test card', category: t.c.meals,
      content: 'Date,Merchant,Amount,Id\n2026-09-12,Lunch with client,12.30,pantry-card-purchase',
      mapping: { dateFormat: 'YYYY-MM-DD', sign: 'purchases-positive', postedDate: 'Date', description: 'Merchant', amount: 'Amount', transactionId: 'Id', wholeFileLast4: '1111' },
    }
    const preview = await h.post('statements/preview', input, t.morgan)
    const imported = await h.post('statements/commit', { ...input, fingerprint: preview.fingerprint }, t.morgan)
    const id = imported.claims[0], claimPath = 'claims/' + id
    const detail = await h.get(claimPath, t.sam), item = detail.items[0]
    let claim = await h.post(claimPath + '/items', {
      version: detail.claim.version, item: item.id, kind: 'receipt', date: item.spent_on, merchant: item.merchant, amount: '12.30',
      allocations: [{ category: t.c.meals, amount: '7.30' }, { category: t.c.travel, amount: '5.00' }],
    }, t.sam)
    const original = await receipt('hotel')
    claim = (await h.post(claimPath + '/receipts', { version: claim.version, item: item.id, ...original }, t.sam)).claim

    const connect = { version: 0, consent: true, origin, credential }
    await h.post(root + '/connect', connect, t.sam, 403)
    await h.get(root, t.sam, 403)
    let state = await h.post(root + '/connect', connect, t.morgan)
    assert.equal(state.connected, true)
    assert.ok(!JSON.stringify(state).includes(credential))
    const map = async (kind, source, accountId) => {
      state = await h.post(root + '/mappings', { version: state.version, kind, source, accountId }, t.morgan)
    }
    await map('expense', '6300', accounts.meals)
    await map('card', card.id, accounts.card)
    const worker = await h.mf.getWorker()
    const schedule = hour => worker.scheduled({ scheduledTime: Date.UTC(2026, 8, 15, hour), cron: '0 * * * *' })
    await schedule(1)
    claim = await h.post(claimPath + '/submit', { version: claim.version }, t.sam)
    assert.equal(claim.status, 'submitted')
    await schedule(2)
    assert.equal(pantry.requests.length, 0)
    claim = await h.post(claimPath + '/decision', { version: claim.version, revision: claim.revision, decision: 'approved', acknowledge: true }, t.priya)
    assert.equal(claim.status, 'approved')
    await schedule(3)
    assert.equal(pantry.requests.length, 0, 'unmapped allocation prevents partial posting')
    assert.match((await h.get(root, t.morgan)).postings[0].last_error, /6200/)
    await map('expense', '6200', accounts.travel)

    await schedule(4)
    assert.equal(pantry.records.journals.length, 1)
    assert.equal(pantry.records.documents.length, 0)
    state = await h.get(root, t.morgan)
    assert.match(state.postings[0].last_error, /HTTP 502/)
    assert.equal(state.postings[0].journal_id, null)
    await map('expense', '6300', accounts.other)
    await schedule(5)
    assert.equal(pantry.records.documents.length, 1)
    state = await h.get(root, t.morgan)
    assert.ok(state.postings[0].journal_id)
    assert.equal(state.postings[0].document_id, null)
    await schedule(6)
    await schedule(7)

    const [journal] = pantry.records.journals, [document] = pantry.records.documents
    assert.equal(journal.date, '2026-09-12')
    assert.deepEqual(journal.lines, [
      { accountId: accounts.meals, debit: '7.30' },
      { accountId: accounts.travel, debit: '5.00' },
      { accountId: accounts.card, credit: '12.30' },
    ])
    assert.equal(document.linkedId, journal.id)
    assert.equal(document.name, original.name)
    assert.equal(document.mediaType, 'image/png')
    assert.deepEqual(Buffer.from(document.base64, 'base64'), Buffer.from(original.base64, 'base64'))
    assert.equal(pantry.records.journals.length, 1)
    assert.equal(pantry.records.documents.length, 1)
    assert.deepEqual(pantry.requests.map(r => r.path), ['journals', 'journals', 'documents', 'documents'])
    state = await h.get(root, t.morgan)
    assert.deepEqual([state.postings[0].journal_id, state.postings[0].document_id, state.postings[0].last_error], [journal.id, document.id, null])
    assert.ok(state.postings[0].posted_at)
    const history = (await h.get('history', t.morgan)).lines.filter(l => l.action.startsWith('pantry-card-'))
    assert.equal(history.filter(l => l.action === 'pantry-card-journal-posted').length, 1)
    assert.equal(history.filter(l => l.action === 'pantry-card-receipt-attached').length, 1)
    assert.ok(history.every(l => l.channel === 'schedule'))
  } finally { await h.close() }
})
