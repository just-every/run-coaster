import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { validateCoasterArchive } from '../scripts/installer/portability.mjs'
import { records, rows } from './browser-archive.mjs'
import { command, fresh } from './browser-runtime.mjs'
import { agency, harness, receipt } from './harness.mjs'

const root = 'accounting/pantry'
const origin = 'http://127.0.0.1:19876'
const api = '/api/pantry/integration/v1/'
const accounts = { meals: 'meals-expense', travel: 'travel-expense', card: 'card-liability', other: 'other-expense' }
const credential = crypto.randomUUID()
const cents = value => {
  const [units, minor] = value.split('.')
  return Number(units) * 100 + Number(minor)
}

// Contract fixture for the Pantry network boundary. A reply can be discarded
// only after the remote record and its idempotency key have both been stored.
function pantryEdge() {
  const records = { journals: [], documents: [] }, keys = new Map(), requests = [], reads = []
  const lose = new Set(['journals', 'documents'])
  return { origin, accounts, credential, currency: 'AUD', requests, reads, lose,
    async readback() { return records },
    async bytes(document) { return Buffer.from(document.base64, 'base64') },
    async fetch(request) {
      assert.ok(request.headers.get('authorization') === 'Bearer ' + credential)
      const url = new URL(request.url)
      const path = url.pathname.slice(api.length)
      if (request.method === 'GET') {
        reads.push(path)
        if (path === 'state') return Response.json({ accounts: Object.values(accounts).map(id => ({ id, type: id === accounts.card ? 'liability' : 'expense' })) })
        assert.equal(path, 'journals')
        const entries = records.journals.filter(j => j.memo === url.searchParams.get('memo')).map(j => ({
          id: j.id, memo: j.memo, status: j.status, entry_date: j.date,
          lines: j.lines.map(line => ({account_id: line.accountId, debit_cents: line.debit ? cents(line.debit) : 0, credit_cents: line.credit ? cents(line.credit) : 0})),
        }))
        return Response.json({ entries, nextCursor: null })
      }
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
        record.status = 'posted'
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
    },
  }
}

function localPantry() {
  const url = new URL(process.env.PANTRY_TEST_ORIGIN)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'Use a disposable loopback Pantry installation')
  assert.equal(url.href, url.origin + '/', 'Provide only the origin')
  const credential = process.env.PANTRY_TEST_CREDENTIAL
  const accounts = {
    meals: process.env.PANTRY_TEST_MEALS_ACCOUNT, travel: process.env.PANTRY_TEST_TRAVEL_ACCOUNT,
    card: process.env.PANTRY_TEST_CARD_ACCOUNT, other: process.env.PANTRY_TEST_TRAVEL_ACCOUNT,
  }
  assert.ok(credential && accounts.meals && accounts.travel && accounts.card, 'Supply the Pantry test credential and mapped account IDs')
  assert.equal(new Set([accounts.meals, accounts.travel, accounts.card]).size, 3, 'Use three distinct Pantry accounts')
  const requests = [], lose = new Set(['journals', 'documents'])
  const get = async path => {
    const response = await fetch(url.origin + api + path, { headers: { authorization: 'Bearer ' + credential }, redirect: 'error' })
    assert.ok(response.ok, `Pantry read failed with HTTP ${response.status}`)
    return response
  }
  return { origin: url.origin, credential, accounts, currency: 'USD', requests,
    async readback(name) {
      const request = requests.find(r => r.path === 'journals')
      const journalQuery = new URLSearchParams({ memo: JSON.parse(request.body).memo })
      const documentQuery = new URLSearchParams({ name })
      const entries = await (await get('journals?' + journalQuery)).json()
      const files = await (await get('documents?' + documentQuery)).json()
      assert.ok(!entries.nextCursor && !files.nextCursor, 'Expected one page for the exact test references')
      return { journals: entries.entries, documents: files.documents }
    },
    async bytes(document) {
      return Buffer.from(await (await get('documents/' + encodeURIComponent(document.id))).arrayBuffer())
    },
    async fetch(request) {
      const path = new URL(request.url).pathname.slice(api.length)
      if (request.method === 'POST') requests.push({ path, key: request.headers.get('idempotency-key'), body: await request.clone().text() })
      const response = await fetch(request)
      if (response.ok && lose.delete(path)) {
        await response.body?.cancel()
        return new Response(null, { status: 502 })
      }
      return response
    },
  }
}

async function provePosting(pantry, { withdrawAfterLoss = false, installation, keepConnected = false } = {}) {
  const { accounts, credential, origin, currency } = pantry
  const h = await harness({ pantryEdge: pantry, ...(installation ? databaseAt(installation) : {}) })

  try {
    const t = await agency(h)
    if (currency !== 'AUD') {
      await h.post('settings/business', { name: 'Harbour & Finch Studio', currency, timezone: 'America/Chicago', receiptThreshold: '' })
    }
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
    const original = { ...await receipt('hotel'), name: `pantry-${crypto.randomUUID()}.png` }
    claim = (await h.post(claimPath + '/receipts', { version: claim.version, item: item.id, ...original }, t.sam)).claim

    const connect = { version: 0, consent: true, origin, credential, currency }
    await h.post(root + '/connect', connect, t.sam, 403)
    await h.get(root, t.sam, 403)
    await h.post(root + '/connect', { ...connect, currency: currency === 'USD' ? 'AUD' : 'USD' }, t.morgan, 409)
    assert.equal(pantry.reads?.length ?? 0, 0, 'Pantry receives no request before consent from an allowed role')
    let state = await h.post(root + '/connect', connect, t.morgan)
    assert.equal(state.connected, true)
    assert.ok(!JSON.stringify(state).includes(credential))
    const map = async (kind, source, accountId) => {
      state = await h.post(root + '/mappings', { version: state.version, kind, source, accountId }, t.morgan)
    }
    assert.ok((await h.get(root + '/accounts', t.morgan)).accounts.some(a => a.id === accounts.card))
    await h.post(root + '/mappings', { version: state.version, kind: 'card', source: card.id, accountId: accounts.meals }, t.morgan, 400)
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
    let records = await pantry.readback(original.name)
    assert.equal(records.journals.length, 1)
    assert.equal(records.documents.length, 0)
    state = await h.get(root, t.morgan)
    assert.match(state.postings[0].last_error, /HTTP 502/)
    assert.equal(state.postings[0].journal_id, null)
    if (withdrawAfterLoss) {
      pantry.lose.add('journals')
      claim = await h.post(claimPath + '/unapprove', { version: claim.version, to: 'approver', reason: 'Check the allocation again' }, t.priya)
      assert.equal(claim.status, 'submitted')
      await schedule(5)
      await schedule(6)
      await schedule(7)
      const [purchase, reversal] = (await pantry.readback()).journals
      assert.ok(pantry.reads.includes('journals'), 'a withdrawn purchase is recovered with a read')
      assert.deepEqual(pantry.requests.map(r => r.path), ['journals', 'journals', 'journals'])
      assert.deepEqual(pantry.requests[1], pantry.requests[2], 'a lost reversal reply reuses the same body and key')
      assert.deepEqual(reversal.lines, purchase.lines.map(line => line.debit
        ? { accountId: line.accountId, credit: line.debit }
        : { accountId: line.accountId, debit: line.credit }))
      assert.equal((await pantry.readback()).documents.length, 0)
      state = await h.get(root, t.morgan)
      assert.deepEqual([state.postings[0].journal_id, state.postings[0].reversal_id], [purchase.id, reversal.id])
      assert.ok(state.postings[0].unapproved_at)
      claim = await h.post(claimPath + '/decision', { version: claim.version, revision: claim.revision, decision: 'approved', acknowledge: true }, t.priya)
      await schedule(8)
      await schedule(9)
      records = await pantry.readback()
      assert.equal(records.journals.length, 3, 'fresh approval posts a replacement after the old journal was reversed')
      assert.equal(records.documents.length, 1)
      assert.equal(records.documents[0].linkedId, records.journals[2].id)
      assert.notEqual(pantry.requests[0].key, pantry.requests[3].key)
      const history = (await h.get('history', t.morgan)).lines.filter(l => l.action === 'pantry-card-journal-reversed')
      assert.equal(history.length, 1)
      assert.equal(history[0].channel, 'schedule')
      return
    }
    state = await h.post(root + '/disconnect', { version: state.version, consent: true }, t.morgan)
    await schedule(5)
    assert.equal(pantry.requests.length, 1, 'disconnect pauses a reserved request')
    const reconnect = { ...connect, version: state.version }
    await h.post(root + '/connect', { ...reconnect, origin: 'https://other-pantry.example.invalid' }, t.morgan, 409)
    await h.post(root + '/connect', { ...reconnect, credential: crypto.randomUUID() }, t.morgan, 409)
    state = await h.post(root + '/connect', reconnect, t.morgan)
    await map('expense', '6300', accounts.other)
    await schedule(6)
    records = await pantry.readback(original.name)
    assert.equal(records.documents.length, 1)
    state = await h.get(root, t.morgan)
    assert.ok(state.postings[0].journal_id)
    assert.equal(state.postings[0].document_id, null)
    await schedule(7)
    await schedule(8)

    records = await pantry.readback(original.name)
    assert.equal(records.journals.length, 1)
    assert.equal(records.documents.length, 1)
    const [journal] = records.journals, [document] = records.documents
    assert.equal(journal.entry_date ?? journal.date, '2026-09-12')
    if (currency === 'USD') assert.equal(journal.status, 'posted')
    const journalLines = journal.lines.map(line => [
      line.account_id ?? line.accountId,
      line.debit_cents ?? (line.debit ? cents(line.debit) : 0),
      line.credit_cents ?? (line.credit ? cents(line.credit) : 0),
    ])
    assert.deepEqual(journalLines.sort(), [[accounts.meals, 730, 0], [accounts.travel, 500, 0], [accounts.card, 0, 1230]].sort())
    assert.equal(document.linked_id ?? document.linkedId, journal.id)
    assert.equal(document.name, original.name)
    assert.equal(document.media_type ?? document.mediaType, 'image/png')
    assert.deepEqual(await pantry.bytes(document), Buffer.from(original.base64, 'base64'))
    assert.deepEqual(pantry.requests.map(r => r.path), ['journals', 'journals', 'documents', 'documents'])
    assert.deepEqual(pantry.requests[0], pantry.requests[1])
    assert.deepEqual(pantry.requests[2], pantry.requests[3])
    state = await h.get(root, t.morgan)
    assert.deepEqual([state.postings[0].journal_id, state.postings[0].document_id, state.postings[0].last_error], [journal.id, document.id, null])
    assert.ok(state.postings[0].posted_at)
    const history = (await h.get('history', t.morgan)).lines.filter(l => l.action.startsWith('pantry-card-'))
    assert.equal(history.filter(l => l.action === 'pantry-card-journal-posted').length, 1)
    assert.equal(history.filter(l => l.action === 'pantry-card-receipt-attached').length, 1)
    assert.ok(history.every(l => l.channel === 'schedule'))
    const readsBefore = pantry.reads?.length
    state = await h.post(root + '/disconnect', { version: state.version, consent: true }, t.morgan)
    await h.post(root + '/connect', { ...connect, version: state.version, credential: crypto.randomUUID() }, t.morgan, 409)
    assert.equal(pantry.reads?.length, readsBefore, 'a different credential at the same origin is refused before any egress, even after all writes settle')
    if (keepConnected) await h.post(root + '/connect', { ...connect, version: state.version }, t.morgan)
  } finally { await h.close() }
}

test('ACCT-003 final approval posts balanced company-card purchases and exact receipts once through both lost responses',
  () => provePosting(pantryEdge()))

test('ACCT-003 withdrawal after a lost journal response reads back and reverses that journal once, then permits a fresh approval',
  () => provePosting(pantryEdge(), { withdrawAfterLoss: true }))

test('ACCT-003 local Pantry installation posts a single journal and exact receipt after reply loss',
  { skip: !process.env.PANTRY_TEST_ORIGIN && 'No disposable Pantry installation configured' },
  () => provePosting(localPantry()))

const databaseAt = installation => ({ persistencePath: join(installation, '.wrangler/state/v3'), databaseId: 'local-foundation-only' })

test('COA-012 Pantry mappings, financial evidence and retry identities survive real RER export and restore',
  { skip: !process.env.COASTER_PANTRY_ARCHIVE && 'Set COASTER_PANTRY_ARCHIVE=1 for the CLI archive journey' }, async () => {
    const roots = [], pantry = pantryEdge()
    let restored
    try {
      const source = await fresh()
      roots.push(source)
      const destination = await fresh()
      roots.push(destination)
      await command(source, ['install'])
      await command(destination, ['install'])
      await provePosting(pantry, { installation: source, keepConnected: true })
      await command(source, ['export', '--output', 'exports/pantry.rer'])
      const archive = join(source, 'exports/pantry.rer'), original = await readFile(archive, 'utf8')
      const exported = await records(archive), expected = rows(exported)
      assert.ok(!original.includes(pantry.credential), 'archive excludes the Pantry credential')
      assert.ok(expected.some(row => row.table === 'c_pantry_postings'))
      assert.ok(!expected.some(row => row.table === 'c_pantry_credentials'), 'archive excludes the encrypted credential table')

      const read = async table => expected.filter(item => item.table === table).map(item => item.row)
      await validateCoasterArchive(read, exported[0])
      const invalidRead = async table => (await read(table)).map(row => {
        if (table !== 'c_pantry_postings') return row
        const body = JSON.parse(row.journal_body)
        body.lines.at(-1).credit = '13.30'
        return { ...row, journal_body: JSON.stringify(body) }
      })
      await assert.rejects(validateCoasterArchive(invalidRead, exported[0]), { code: 'coaster_pantry_posting' })
      await mkdir(join(destination, 'exports'), { recursive: true })
      await writeFile(join(destination, 'exports/pantry.rer'), original, { mode: 0o600 })
      await command(destination, ['import', '--input', 'exports/pantry.rer', '--yes'])
      await command(destination, ['export', '--output', 'exports/restored.rer'])
      assert.deepEqual(rows(await records(join(destination, 'exports/restored.rer'))), expected,
        'export restores every portable field, including the original receipt and schedule history')

      restored = await harness({ ...databaseAt(destination), existingDatabase: true, pantryEdge: pantry })
      const status = await restored.get(root)
      assert.equal(status.connected, false)
      const reconnect = { version: status.version, origin: pantry.origin, currency: pantry.currency, consent: true }
      const prior = pantry.reads.length
      await restored.post(root + '/connect', { ...reconnect, credential: crypto.randomUUID() }, restored.owner, 409)
      assert.equal(pantry.reads.length, prior)
      await restored.post(root + '/connect', { ...reconnect, credential: pantry.credential })
      const worker = await restored.mf.getWorker()
      await worker.scheduled({ scheduledTime: Date.UTC(2026, 8, 16), cron: '0 * * * *' })
      assert.equal(pantry.requests.length, 4, 'posted purchases and attached originals are skipped after restore')
    } finally {
      await restored?.close()
      await Promise.all(roots.map(path => rm(path, { recursive: true, force: true })))
    }
  })
