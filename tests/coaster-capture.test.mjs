import { preserveReceiptCustody1 } from './journeys/receipt-custody-1.mjs'
import { preserveReceiptCustody2 } from './journeys/receipt-custody-2.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { agency, harness } from './harness.mjs'
import { captureFiles } from './fixtures/capture-files.mjs'
import { hotelFolio } from './fixtures/hotel-folio.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const SAM = 'sam@harbourfinch.example'

async function upload(h,cookie,name,bytes,{ source = 'upload', headers = {}, extra, files, status = 200 } = {}) {
  const form = new FormData()
  form.append('file',new Blob([bytes],{ type: 'application/octet-stream' }),name)
  form.append('source',source)
  if (extra) for (const [key,value] of Object.entries(extra)) form.append(key,value)
  if (files) form.append('file',new Blob([bytes]),'another.png')
  const encoded = new Request(`${h.origin}/api/coaster/receipt-inbox`, { method: 'POST', headers: { origin: h.origin, cookie, ...headers }, body: form })
  // Submit the real multipart request to the Worker's HTTP door directly. A
  // bounded refusal can cancel its body before the local TCP proxy finishes it.
  const response = await (await h.mf.getWorker()).fetch(encoded.url, { method: 'POST', headers: Object.fromEntries(encoded.headers), body: await encoded.arrayBuffer() })
  const value = await response.json()
  assert.equal(response.status,status,JSON.stringify(value))
  return value.receipt ?? value
}

async function download(h,cookie,id,status = 200,headers = {}) {
  const response = await h.mf.dispatchFetch(`${h.origin}/api/coaster/receipt-inbox/${id}`,{ headers: { cookie,...headers } })
  assert.equal(response.status,status,'receipt download status')
  if (status !== 200) return
  assert.match(response.headers.get('cache-control'),/no-store/)
  assert.equal(response.headers.get('x-content-type-options'),'nosniff')
  return { bytes: Buffer.from(await response.arrayBuffer()),mediaType: response.headers.get('content-type') }
}

test('MOBILE-002 queued uploads are account-bound and concurrent retries keep just one original', async () => {
  const h = await harness()
  try {
    const team = await agency(h)
    const { files: [photo] } = await captureFiles()
    const { receiptQueueAccount } = await h.get('state', team.sam)
    const headers = { 'idempotency-key': crypto.randomUUID(), 'x-coaster-receipt-account': receiptQueueAccount }
    const name = 'offline-original', send = () => upload(h, team.sam, name, photo.bytes, { source: 'camera', headers })
    await upload(h, team.alex, name, photo.bytes, { source: 'camera', headers, status: 403 })
    assert.deepEqual((await h.get('receipt-inbox', team.alex)).receipts, [])
    const [first, second] = await Promise.all([send(), send()])
    assert.equal(first.id, second.id)
    assert.equal((await send()).id, first.id)
    await upload(h, team.sam, 'different-name', photo.bytes, { source: 'camera', headers, status: 422 })
    const { receipts } = await h.get('receipt-inbox', team.sam)
    assert.deepEqual(receipts.map(row => row.id), [first.id])
    assert.deepEqual((await download(h, team.sam, first.id)).bytes, photo.bytes)
    const bucket = await h.mf.getR2Bucket('COASTER_RECEIPTS')
    assert.equal((await bucket.list()).objects.length, 1, 'a concurrent retry leaves no extra stored object')
  } finally { await h.close() }
})

test('MOBILE-002 queued receipt bytes survive a lost D1 commit acknowledgment', async () => {
  let dropped = false
  const h = await harness({
    bindings: { TEST_RECEIPT_COMMIT_ACK: '1' },
    d1Barrier: async request => {
      if (!dropped && new URL(request.url).pathname === '/after-receipt-commit') {
        dropped = true
        return new Response(null, { status: 503 })
      }
      return new Response('ok')
    },
  })
  try {
    const { sam } = await agency(h)
    const { files: [photo] } = await captureFiles()
    const { receiptQueueAccount } = await h.get('state', sam)
    const headers = { 'idempotency-key': crypto.randomUUID(), 'x-coaster-receipt-account': receiptQueueAccount }
    const send = () => upload(h, sam, 'offline-original', photo.bytes, { source: 'camera', headers })
    const original = await send()
    assert.ok(dropped)
    assert.equal((await send()).id, original.id)
    assert.deepEqual((await h.get('receipt-inbox', sam)).receipts.map(row => row.id), [original.id])
    assert.deepEqual((await download(h, sam, original.id)).bytes, photo.bytes)
  } finally { await h.close() }
})

test('CAPTURE-003 upload reads a complete hotel stay locally and withholds conflicting totals', async () => {
  const h = await harness({ bindings: { AI_ENABLED: 'false' } })
  try {
    const team = await agency(h)
    assert.equal((await h.get('settings/receipt-reading')).enabled, false)
    await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/Chicago', receiptThreshold: '', perDiem: '75', salesTaxAccount: 'Lodging tax' })
    const outbound = h.outbound.length
    const pdf = await hotelFolio()
    const { receiptQueueAccount } = await h.get('state', team.sam)
    const headers = { 'idempotency-key': crypto.randomUUID(), 'x-coaster-receipt-account': receiptQueueAccount }
    const sendFolio = () => upload(h, team.sam, 'blake-street.pdf', pdf, { headers })
    const original = await sendFolio()
    assert.equal((await sendFolio()).id, original.id, 'retrying the folio keeps its original and reading')
    assert.equal(original.state, 'read')
    assert.equal(original.matchChoice.enabled, false)
    const path = `receipt-inbox/${original.id}/reading`
    const reading = await h.get(path, team.sam)
    assert.equal(reading.method, 'local-hotel-folio')
    assert.equal(reading.history[0].usage.pages, 2)
    assert.equal(reading.state, 'read')
    const { merchant, date, total, amount, subtotal, salesTax, currency, lineItems } = reading.prefill
    assert.deepEqual({ merchant, date, total, amount, subtotal, salesTax, currency }, {
      merchant: 'Blake Street Hotel', date: '2026-10-08', total: '412.80', amount: '412.80', subtotal: '358.00', salesTax: '54.80', currency: 'USD',
    })
    assert.deepEqual(lineItems.map(i => [i.amount, i.regions[0].page]), [['179.00', 1], ['179.00', 2]])
    assert.deepEqual(reading.fields.salesTax.regions.map(r => r.page), [1, 2])
    assert.deepEqual(reading.fields.total.regions.map(r => [r.page, r.text]), [[2, 'Folio total $412.80']])
    assert.ok(reading.fields.total.regions.every(r => r.x + r.width <= 1 && r.y + r.height <= 1 && r.width > 0 && r.height > 0))
    assert.deepEqual((await download(h, team.sam, original.id)).bytes, pdf)
    await h.get(path, team.alex, 404)
    await h.get(path, h.owner, 404)
    assert.deepEqual((await h.get('state', team.sam)).claims, [], 'upload prepares values in the inbox')
    const claim = await h.post('expenses', { kind: 'receipt', merchant, date, amount, currency, salesTax, allocations: [{ category: team.c.travel }] }, team.sam)
    const [expense] = (await h.get(`claims/${claim.id}`, team.sam)).items
    assert.equal(expense.amount_minor, 41280)
    assert.equal(expense.sales_tax_minor, 5480)
    assert.equal(expense.allocations[0].amount_minor, 35800)

    const balance = await upload(h, team.sam, 'folio-with-balance.pdf', await hotelFolio({ balance: true }))
    const balanceReading = await h.get('receipt-inbox/' + balance.id + '/reading', team.sam)
    assert.equal(balanceReading.prefill.amount, '412.80')
    assert.deepEqual(balanceReading.fields.total.regions.map(r => r.text), ['Balance $412.80'])

    const ambiguous = await upload(h, team.sam, 'conflicting-folio.pdf', await hotelFolio({ ambiguous: true }))
    assert.equal(ambiguous.state, 'needs-attention')
    const ambiguousPath = `receipt-inbox/${ambiguous.id}/reading`
    const pending = await h.get(ambiguousPath, team.sam)
    assert.equal(pending.fields.total.value, null)
    assert.equal(pending.fields.total.review, true)
    assert.match(pending.fields.total.reasons.join(' '), /conflicting stay totals/)
    assert.deepEqual(pending.fields.total.regions.map(r => [r.page, r.text]), [[1, 'Folio total $206.40'], [2, 'Folio total $412.80']])
    assert.equal(pending.prefill.amount, undefined)
    assert.equal(pending.prefill.total, undefined)
    assert.equal(pending.prefill.subtotal, undefined)
    assert.equal(pending.prefill.salesTax, undefined)
    assert.equal(pending.prefill.lineItems, undefined)
    assert.equal(pending.prefill.merchant, merchant)
    const partialStay = await h.post(`${ambiguousPath}/corrections`, {
      expectedSequence: ambiguous.lifecycleSequence, expectedReadingSequence: pending.sequence, values: { total: '206.40' },
    }, team.sam)
    assert.equal(partialStay.prefill.amount, '206.40')
    assert.equal(partialStay.prefill.subtotal, undefined)
    assert.equal(partialStay.prefill.salesTax, undefined)
    assert.match(partialStay.fields.salesTax.reasons.join(' '), /do not reconcile/)
    const confirmed = await h.post(`${ambiguousPath}/corrections`, {
      expectedSequence: ambiguous.lifecycleSequence, expectedReadingSequence: partialStay.sequence, values: { total: '412.80' },
    }, team.sam)
    assert.equal(confirmed.prefill.amount, '412.80')
    assert.equal(confirmed.prefill.subtotal, '358.00')
    assert.equal(confirmed.prefill.salesTax, '54.80')
    assert.equal(confirmed.fields.total.source, 'person')
    assert.deepEqual(confirmed.history[0].fields.total, pending.fields.total)
    assert.equal(confirmed.method, 'local-hotel-folio')

    const noCurrency = await upload(h, team.sam, 'folio-with-dollar-signs.pdf', await hotelFolio({ currency: '' }))
    assert.equal(noCurrency.state, 'needs-attention')
    const noCurrencyReading = await h.get(`receipt-inbox/${noCurrency.id}/reading`, team.sam)
    assert.equal(noCurrencyReading.prefill.amount, '412.80')
    assert.equal(noCurrencyReading.prefill.currency, undefined)
    assert.equal(noCurrencyReading.fields.currency.review, true)

    const standing = 'settings/receipt-reading/matching'
    const notice = original.matchChoice.notice
    await h.post(standing, { version: 0, enabled: true, consent: true, notice }, team.sam)
    const optedIn = await upload(h, team.sam, 'standing-folio.pdf', pdf)
    assert.equal(optedIn.matchChoice.enabled, true)
    assert.deepEqual(optedIn.matchChoice.details, { merchant, date, totalMinor: 41280, currency, last4: null })
    assert.equal(optedIn.lifecycleSequence, 1)
    assert.equal((await upload(h, team.alex, 'other-employee-folio.pdf', pdf)).matchChoice.enabled, false)
    const chosen = await upload(h, team.sam, 'standing-conflict.pdf', await hotelFolio({ ambiguous: true }))
    assert.equal(chosen.matchChoice.enabled, false)
    await h.post(`receipt-inbox/${chosen.id}/reading/corrections`, {
      expectedSequence: 0, expectedReadingSequence: 1, values: { total: '412.80' },
    }, team.sam)
    assert.equal((await h.get('receipt-inbox', team.sam)).receipts.find(r => r.id === chosen.id).matchChoice.enabled, true)
    await h.post(standing, { version: 1, enabled: false }, team.sam)
    assert.equal((await upload(h, team.sam, 'standing-revoked.pdf', pdf)).matchChoice.enabled, false)
    assert.equal(h.outbound.length, outbound, 'local reading and confirmation make no outbound requests')
  } finally { await h.close() }
})

test('CAPTURE-001 thirty mixed uploads retain exact originals and provenance in a private inbox, including an 8 MB three-page PDF and HEIC; one refusal leaves valid files intact', async () => {
  await preserveReceiptCustody1()
  await preserveReceiptCustody2()
  await (async () => {
  const h = await harness()
  try {
    const team = await agency(h), before = Date.now()
    const { files,oversized } = await captureFiles()
    const uploaded = []
    for (let index = 0; index < 30; index++) {
      const input = files[index], name = input.name
      const receipt = await upload(h,team.sam,name,input.bytes,{ source: index === 0 ? 'camera' : 'upload' })
      assert.ok(receipt.id, 'each successful file has an inbox identity')
      assert.deepEqual([receipt.name,receipt.mediaType,receipt.size,receipt.sha256,receipt.uploadedBy],[name,input.mediaType,input.bytes.length,sha(input.bytes),SAM])
      assert.ok(Date.parse(receipt.uploadedAt) >= before && Date.parse(receipt.uploadedAt) <= Date.now())
      assert.equal(receipt.state,'needs-attention')
      assert.match(receipt.attentionReason,/manual|manually/i,'no reader is misrepresented as a successful read')
      assert.equal(receipt.source,index === 0 ? 'camera' : 'upload')
      assert.ok(receipt.history.some(event => event.state === 'received'))
      assert.equal(receipt.history.at(-1).state,receipt.state)
      for (const [eventIndex,event] of receipt.history.entries()) {
        assert.deepEqual([event.sequence,event.actorEmail,event.onBehalfOf,event.channel],[eventIndex + 1,SAM,null,'app'])
        assert.ok(Date.parse(event.at) >= Date.parse(receipt.uploadedAt))
      }
      uploaded.push({ receipt,input })
      if (index === 9) {
        const refused = await upload(h,team.sam,oversized.name,oversized.bytes,{ status: 413 })
        assert.match(refused.error,/10 MB/)
      }
    }
    const inbox = await h.get('receipt-inbox',team.sam)
    assert.equal(inbox.receipts.length,30)
    assert.deepEqual(new Set(inbox.receipts.map(r => r.id)),new Set(uploaded.map(({receipt}) => receipt.id)))
    assert.deepEqual(inbox.receipts.map(r => [r.name,r.state,r.size,r.sha256]).sort(), uploaded.map(({ receipt }) => [receipt.name,'needs-attention',receipt.size,receipt.sha256]).sort(), 'the inbox retains every original and its processing state after the refused file')
    const bucket = await h.mf.getR2Bucket('COASTER_RECEIPTS')
    for (const { receipt,input } of uploaded) {
      const downloaded = await download(h,team.sam,receipt.id)
      assert.deepEqual(downloaded.bytes,input.bytes)
      assert.equal(downloaded.mediaType,input.mediaType)
      const evidence = await h.db.prepare('SELECT * FROM c_capture_receipts WHERE id=?').bind(receipt.id).first()
      assert.deepEqual([evidence.sha256,evidence.size,evidence.uploaded_by,evidence.name,evidence.media_type,evidence.uploaded_at],[sha(input.bytes),input.bytes.length,SAM,receipt.name,input.mediaType,receipt.uploadedAt])
      assert.deepEqual(Buffer.from(await (await bucket.get(evidence.object_key)).arrayBuffer()),input.bytes)
    }
    for (const cookie of [team.alex,team.priya,team.morgan,h.owner]) {
      assert.deepEqual((await h.get('receipt-inbox',cookie)).receipts,[])
      await download(h,cookie,uploaded[0].receipt.id,404)
    }
    const globalHistory = await h.get('history?q=receipt-1')
    assert.equal(globalHistory.lines.length,0,'private inbox filenames do not leak into the global audit history')
    assert.deepEqual((await h.get('state',team.sam)).claims,[],'capture does not manufacture a claim')
    const key = await h.post('agent-keys',{ label: 'Receipt preparer' },team.sam)
    assert.equal((await h.send('/api/coaster/receipt-inbox',undefined,'',{ authorization: `Bearer ${key.token}` })).status,401)
    await download(h,'',uploaded[0].receipt.id,401)

    const first=uploaded[0].receipt,second=uploaded[1].receipt
    await h.post(`receipt-inbox/${first.id}/discard`,{expectedSequence:0,reason:'Private duplicate'},team.alex,404)
    const discarded=(await h.post(`receipt-inbox/${first.id}/discard`,{expectedSequence:0,reason:'Private duplicate'},team.sam)).receipt
    assert.equal(discarded.disposition,'discarded')
    await h.post(`receipt-inbox/${first.id}/discard`,{expectedSequence:1,reason:'Replay'},team.sam,409)
    assert.deepEqual((await download(h,team.sam,first.id)).bytes,uploaded[0].input.bytes)
    const duplicate=await upload(h,team.sam,'duplicate.png',uploaded[1].input.bytes)
    const merged=(await h.post(`receipt-inbox/${duplicate.id}/merge`,{expectedSequence:0,survivorId:second.id},team.sam)).receipt
    assert.equal(merged.disposition,'merged')
    let c=await h.post('claims',{title:'Private receipt to report'},team.sam)
    c=await h.post(`claims/${c.id}/items`,{version:c.version,kind:'receipt',date:'2026-06-10',merchant:'Office supplier',amount:'20.00',allocations:[{category:team.c.office}]},team.sam)
    const item=(await h.get(`claims/${c.id}`,team.sam)).items[0]
    const attached=await h.post(`receipt-inbox/${second.id}/attach`,{expectedSequence:0,claimId:c.id,itemId:item.id,version:c.version},team.sam)
    assert.ok((await h.get(`claims/${c.id}`,team.sam)).items[0].receipt_id)
    let original=(await h.get('receipt-inbox',team.sam)).receipts.find(r=>r.id===second.id)
    c=(await h.get(`claims/${c.id}`,team.sam)).claim
    await h.post(`receipt-inbox/${second.id}/detach`,{expectedSequence:original.lifecycleSequence,claimId:c.id,itemId:item.id,version:c.version},team.sam)
    assert.equal((await h.get(`claims/${c.id}`,team.sam)).items[0].receipt_id,null)

    // Email is another intake door into this same private inbox. Known senders
    // retain their exact source mail; an unknown alias needs a native proof.
    const {receiptAddress,threeMails,receiptMail,deliverMail,aliasCode}=await import('./fixtures/receipt-email.mjs')
    await h.post('settings/receipt-email',{address:receiptAddress,consent:true})
    const oldInbox=(await h.get('receipt-inbox',team.sam)).receipts
    const mailed=await threeMails(h)
    let mailReceipts=(await h.get('receipt-inbox',team.sam)).receipts.filter(r=>!oldInbox.some(old=>old.id===r.id))
    assert.equal(mailReceipts.length,3)
    for(const receipt of mailReceipts){
      const response=await h.mf.dispatchFetch(h.origin+receipt.emailSource.sourceUrl,{headers:{cookie:team.sam}})
      const source=Buffer.from(await response.arrayBuffer())
      assert.ok(mailed.originals.some(raw=>raw.equals(source)))
      await h.get('receipt-inbox/'+receipt.id+'/source',team.alex,404)
    }
    const mailCount=(await h.get('receipt-inbox',team.sam)).receipts.length
    for(const raw of mailed.originals)await deliverMail(h,raw)
    assert.equal((await h.get('receipt-inbox',team.sam)).receipts.length,mailCount,'source mail replay creates no duplicates')
    const alias='sam.receipts@example.net'
    await deliverMail(h,receiptMail({from:alias}),alias)
    assert.equal((await h.get('settings/receipt-email')).held.length,1)
    assert.equal((await h.get('receipt-inbox',team.sam)).receipts.length,mailCount)
    await h.post('settings/receipt-email/aliases',{email:alias},team.sam)
    await h.post('settings/receipt-email/aliases/confirm',{email:alias,code:aliasCode(h,alias)},team.sam)
    await deliverMail(h,receiptMail({from:alias,subject:'Confirmed alias receipt'}),alias)
    assert.equal((await h.get('receipt-inbox',team.sam)).receipts.length,mailCount+1)
    await h.post('settings/receipt-email/aliases/remove',{email:alias},team.sam)
    await deliverMail(h,receiptMail({from:alias,subject:'Revoked alias'}),alias)
    assert.equal((await h.get('receipt-inbox',team.sam)).receipts.length,mailCount+1)
    // Finance explicitly enables aging originals into empty cash drafts. Neither
    // terminal dispositions nor a repeated scheduler invent amounts or reports.
    await h.post('settings/cash-draft-window/preview',{days:1},team.sam,403)
    const preview=await h.post('settings/cash-draft-window/preview',{days:1},team.morgan)
    await h.post('settings/cash-draft-window',preview,team.morgan)
    const future=Date.now()+2*86400000,worker=await h.mf.getWorker()
    for(let i=0;i<3;i++)await worker.scheduled({scheduledTime:future,cron:'17 * * * *'})
    const aged=(await h.get('receipt-inbox',team.sam)).receipts
    assert.ok(aged.some(r=>r.cashDraft))
    assert.ok(aged.filter(r=>r.disposition!=='active').every(r=>!r.cashDraft))
    const draftIds=aged.filter(r=>r.cashDraft).map(r=>r.cashDraft.claim_id)
    assert.equal(new Set(draftIds).size,draftIds.length)
    for(const id of draftIds){const d=await h.get('claims/'+id,team.sam);assert.equal(d.claim.status,'draft');assert.equal(d.claim.total_minor,0);assert.deepEqual(d.items,[])}
    await worker.scheduled({scheduledTime:future,cron:'17 * * * *'})
    assert.deepEqual((await h.get('receipt-inbox',team.sam)).receipts.filter(r=>r.cashDraft).map(r=>r.cashDraft.claim_id),draftIds)
  } finally { await h.close() }
})()
})
