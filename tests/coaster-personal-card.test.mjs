import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agency, harness } from './harness.mjs'
import { validateLiabilityArchive } from '../scripts/installer/liability-archive.mjs'
import { extractText } from 'unpdf'

const sam = 'sam@harbourfinch.example'
const issuer = 'Synthetic Personal Card'

async function personalCharge(h, t, amount) {
  await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/Chicago', receiptThreshold: '1000.00' })
  await h.post('statements/cards', { issuer, last4: '1111', employee: sam })
  const input = {
    format: 'csv', name: 'personal-card.csv', issuer, category: t.c.office,
    content: `Date,Merchant,Amount,Reference\n2026-10-01,Synthetic Bookshop,${amount},BOOK-1\n`,
    mapping: { dateFormat: 'YYYY-MM-DD', sign: 'purchases-positive', postedDate: 'Date', description: 'Merchant', amount: 'Amount', transactionId: 'Reference', wholeFileLast4: '1111' },
  }
  const preview = await h.post('statements/preview', input, t.morgan)
  assert.equal(preview.importable, 1)
  const statement = await h.post('statements/commit', { ...input, fingerprint: preview.fingerprint }, t.morgan)
  return h.get(`claims/${statement.claims[0]}`, t.sam)
}

async function approvedCash(h, t, cookie, merchant, amount, advance) {
  let claim = await h.post('claims', { title: merchant }, cookie)
  claim = await h.post(`claims/${claim.id}/items`, {
    version: claim.version, kind: 'receipt', date: '2026-10-02', merchant, amount, allocations: [{ category: t.c.office }],
  }, cookie)
  if (advance) claim = await h.post(`claims/${claim.id}/advance`, { version: claim.version, advance }, cookie)
  claim = await h.post(`claims/${claim.id}/submit`, { version: claim.version }, cookie)
  return h.post(`claims/${claim.id}/decision`, { version: claim.version, revision: claim.revision, decision: 'approved', acknowledge: true }, t.priya)
}

const balances = async (h, cookie) => (await h.get('state', cookie)).personalCardBalances
const csvRows = csv => {
  const [head, ...rows] = csv.trim().split('\r\n').map(r => r.slice(1, -1).split('","'))
  return rows.map(r => Object.fromEntries(head.map((column, i) => [column, r[i]])))
}

test('CARD-002 a $40 personal statement charge settles once against a $100 reimbursement', async () => {
  const h = await harness()
  try {
    const t = await agency(h), report = await personalCharge(h, t, '40.00'), [item] = report.items
    const classify = `claims/${report.claim.id}/items/classify`
    const classification = { version: report.claim.version, item: item.id, personal: true }
    await h.post(classify, classification, t.morgan, 403)
    await h.post(classify, classification, t.alex, 403)
    await h.post('delegates', { delegate: 'alex@harbourfinch.example', level: 'full' }, t.sam)
    assert.equal((await h.send(`/api/coaster/${classify}`, classification, t.alex, { 'x-coaster-acting-for': sam })).status, 403)
    assert.equal((await h.send(`/api/coaster/${classify}`, classification, '')).status, 401)
    await h.post(classify, { ...classification, version: 0 }, t.sam, 409)
    assert.equal((await h.post(classify, classification, t.sam)).total_minor, 0)
    await h.post(classify, classification, t.sam, 409)
    assert.deepEqual(await balances(h, t.sam), [{ currency: 'USD', owedMinor: 4000, reservedMinor: 0, settledMinor: 0 }])
    assert.deepEqual(await balances(h, t.alex), [])

    const foreign = await approvedCash(h, t, t.alex, 'Synthetic Taxi', '24.00')
    assert.equal((await h.post('batches', { claims: [foreign.id] }, t.morgan)).total_minor, 2400)
    const claim = await approvedCash(h, t, t.sam, 'Synthetic Office Supplies', '100.00')
    let batch = await h.post('batches', { claims: [claim.id] }, t.morgan)
    const path = `batches/${batch.id}`
    const review = await h.get(path, t.morgan)
    assert.equal(batch.total_minor, 6000)
    assert.deepEqual(review.people.map(p => [p.amountMinor, p.cardDeductionMinor]), [[6000, 4000]])
    assert.deepEqual(review.lines.map(l => l.amountMinor), [10000, -4000])
    assert.deepEqual(await balances(h, t.sam), [{ currency: 'USD', owedMinor: 4000, reservedMinor: 4000, settledMinor: 0 }])
    const read = async table => (await h.db.prepare(`SELECT * FROM ${table}`).all()).results
    await validateLiabilityArchive(read)
    await assert.rejects(validateLiabilityArchive(table => table === 'c_card_repayments' ? [] : read(table)), /coaster_card_liability/)
    const current = (await h.get(`claims/${report.claim.id}`, t.sam)).claim
    await h.post(classify, { ...classification, version: current.version, personal: false }, t.sam, 409)
    await h.post(`${path}/approve`, { version: batch.version, expectedTotal: 10000 }, t.morgan, 409)
    batch = await h.post(`${path}/approve`, { version: batch.version, expectedTotal: 6000 }, t.morgan)
    const accountant = csvRows((await h.get(`${path}/accounting.csv`, t.morgan)))
    assert.deepEqual(accountant.map(l => [l.amount, l.type]), [['100.00', 'receipt'], ['-40.00', 'card-repayment']])
    const [payee] = csvRows((await h.get(`${path}/reimbursements.csv`, t.morgan)))
    assert.deepEqual([payee.employee, payee.amount, payee.personal_card_deduction], [sam, '60.00', '40.00'])
    const template = await h.post('export-templates', { name: 'Offsets', kind: 'reimbursements', columns: [
      { field: 'personal_card_deduction', header: 'Offset' }, { field: 'amount', header: 'Payout' },
    ] }, t.morgan)
    assert.deepEqual(csvRows(await h.get(`${path}/reimbursements.csv?template=${template.id}`, t.morgan)), [
      { Offset: '40.00', Payout: '60.00' },
    ])
    const pdf = await h.mf.dispatchFetch(`${h.origin}/api/coaster/${path}/pdf`, { headers: { cookie: t.morgan } })
    assert.equal(pdf.status, 200)
    const { text: summary } = await extractText(new Uint8Array(await pdf.arrayBuffer()))
    assert.match(summary[0], /Personal card deduction: \$40\.00/)
    assert.match(summary[0], /Total: \$60\.00/)
    const payment = { reference: 'Synthetic payout 001', paidOn: '2026-10-03' }
    await h.post(`${path}/paid`, { ...payment, version: batch.version }, t.morgan, 409)
    batch = await h.post(`${path}/release`, { version: batch.version })
    const pay = { ...payment, version: batch.version }
    const attempts = await Promise.all([h.send(`/api/coaster/${path}/paid`, pay, t.morgan), h.send(`/api/coaster/${path}/paid`, pay, t.morgan)])
    assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409])
    assert.deepEqual(await balances(h, t.sam), [{ currency: 'USD', owedMinor: 0, reservedMinor: 0, settledMinor: 4000 }])
    const history = (await h.get('history', t.morgan)).lines.filter(e => ['card-charge-classified', 'card-repayment-settled'].includes(e.action)).sort((a,b) => a.seq-b.seq)
    assert.deepEqual(history.map(e => [e.action, e.actor_email, e.detail.charge, e.detail.amountMinor]), [
      ['card-charge-classified', sam, item.card_charge_id, 4000],
      ['card-repayment-settled', 'morgan@harbourfinch.example', item.card_charge_id, 4000],
    ])
    batch = (await h.get(path, t.morgan)).batch
    assert.equal(batch.status, 'reimbursed')
    batch = await h.post(`${path}/return`, { version: batch.version, employee: sam, code: 'R03', returnedOn: '2026-10-04' }, t.morgan)
    const returned = (await h.get(path, t.morgan)).people[0]
    assert.deepEqual([returned.paymentRecovery.dueMinor, returned.cardDeductionMinor], [6000, 4000])
    await h.post(`${path}/replacement`, {
      version: batch.version, employee: sam, reference: 'Synthetic replacement 001', paidOn: '2026-10-05',
    }, t.morgan)
    assert.equal((await h.get(path, t.morgan)).people[0].paymentRecovery.dueMinor, 0)
    assert.deepEqual(await balances(h, t.sam), [{ currency: 'USD', owedMinor: 0, reservedMinor: 0, settledMinor: 4000 }])
    const next = await approvedCash(h, t, t.sam, 'Synthetic Conference', '55.00')
    assert.equal((await h.post('batches', { claims: [next.id] }, t.morgan)).total_minor, 5500)

    await validateLiabilityArchive(read)
    await assert.rejects(validateLiabilityArchive(async table => {
      const rows = await read(table)
      return table === 'c_card_repayments' ? rows.map(row => ({ ...row, amount_minor: 4001 })) : rows
    }), /coaster_card_liability/)
    await assert.rejects(h.db.prepare('DELETE FROM c_card_repayments').run(), /settlement is permanent/)

    await h.post('settings/retention', { years: 1 })
    await (await h.mf.getWorker()).scheduled({ scheduledTime: Date.now() + 370 * 86_400_000, cron: '17 * * * *' })
    const { proposal } = await h.get('retention')
    await h.post(`retention/${proposal.id}/confirm`, {})
    await h.get(path, t.morgan, 404)
    assert.deepEqual(await balances(h, t.sam), [{ currency: 'USD', owedMinor: 0, reservedMinor: 0, settledMinor: 4000 }])
    assert.equal((await h.get('history?q=card-repayment-settled', t.morgan)).lines.filter(e => e.action === 'card-repayment-settled').length, 1)
    await validateLiabilityArchive(read)
  } finally { await h.close() }
})

test('CARD-002 taking out a claim recalculates its deduction and carries the unpaid balance', async () => {
  const h = await harness()
  try {
    const t = await agency(h), report = await personalCharge(h, t, '40.00')
    const mark = `claims/${report.claim.id}/items/classify`, item = report.items[0].id
    let version = report.claim.version
    for (const personal of [true, false, true]) {
      version = (await h.post(mark, { version, item, personal }, t.sam)).version
      assert.equal((await balances(h, t.sam)).length, Number(personal))
    }
    const first = await approvedCash(h, t, t.sam, 'Synthetic Fare', '30.00')
    let advance = await h.post('advances', { purpose: 'Synthetic Trip', amount: '5.00' }, t.sam)
    advance = await h.post(`advances/${advance.id}/decision`, { version: advance.version, decision: 'approved' }, t.priya)
    advance = await h.post(`advances/${advance.id}/paid`, {
      version: advance.version, reference: 'Synthetic advance', paidOn: '2026-10-01',
    }, t.morgan)
    const second = await approvedCash(h, t, t.sam, 'Synthetic Parking', '25.00', advance.id)
    let batch = await h.post('batches', { claims: [first.id, second.id] }, t.morgan)
    const path = `batches/${batch.id}`
    assert.equal(batch.total_minor, 1000)
    batch = await h.post(`${path}/remove`, { version: batch.version, claim: first.id }, t.morgan)
    assert.equal(batch.total_minor, 0)
    assert.deepEqual((await h.get(path, t.morgan)).lines.map(l => [l.kind, l.amountMinor]), [
      ['receipt', 2500], ['advance', -500], ['card-repayment', -2000],
    ])
    assert.deepEqual(await balances(h, t.sam), [{ currency: 'USD', owedMinor: 4000, reservedMinor: 2000, settledMinor: 0 }])
    batch = await h.post(`${path}/approve`, { version: batch.version, expectedTotal: 0 }, t.morgan)
    await h.paid(batch.id, batch.version, { reference: 'Personal card offset', paidOn: '2026-10-03' }, t.morgan)
    assert.deepEqual(await balances(h, t.sam), [{ currency: 'USD', owedMinor: 2000, reservedMinor: 0, settledMinor: 2000 }])
    assert.equal((await h.post('batches', { claims: [first.id] }, t.morgan)).total_minor, 1000)
    await validateLiabilityArchive(async table => (await h.db.prepare(`SELECT * FROM ${table}`).all()).results)
  } finally { await h.close() }
})
