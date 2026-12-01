// The one phone smoke: take a receipt through intake, private provenance and
// reasoned discard. Bulk formats, matching and custody run in the HTTP journey.
import assert from 'node:assert/strict'
import { assertAccessible } from './browser-accessibility.mjs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { api, session } from './browser-journey.mjs'
import { hotelFolio } from './fixtures/hotel-folio.mjs'
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')

export async function captureJourney(browser,root,origin,width,evidence,shots){
  const employee=await session(browser,root,origin,'employee',width),{page,context}=employee
  try{
    await page.goto(origin+'/app#/claims')
    const inbox=page.getByRole('region',{name:'Receipt inbox',exact:true}),bytes=await readFile('tests/fixtures/receipts/bistro.png'),name='phone-bistro-smoke.png'
    await inbox.getByLabel('Photograph a receipt',{exact:true}).setInputFiles({name,mimeType:'image/png',buffer:bytes})
    const link=inbox.getByRole('link',{name,exact:true});await link.waitFor()
    const original=(await api(context,origin,'receipt-inbox')).receipts.find(r=>r.name===name)
    assert.equal(original.source,'camera');assert.equal(original.sha256,hash(bytes))
    assert.deepEqual(await (await context.request.get(origin+original.downloadUrl)).body(),bytes)
    const active=inbox.getByRole('region',{name:'Active receipts',exact:true}),row=active.locator('.receipt-inbox-list > li').filter({has:page.getByRole('link',{name,exact:true})})
    await row.getByText('File provenance',{exact:true}).click()
    await row.scrollIntoViewIfNeeded()
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'the receipt inbox fits the phone')
    await assertAccessible(page,'phone receipt');
    let path=join(evidence,'capture-provenance-390.png');await page.screenshot({path,fullPage:true});shots.push({screen:'phone receipt provenance',viewport:width,path})
    const reason='Sam Taylor (EMPLOYEE@DEV.LOCALHOST) kept this duplicate for the records.'
    await row.locator('summary').filter({hasText:`Discard ${name}`}).click()
    await row.getByLabel('Reason',{exact:true}).fill(reason)
    await row.getByRole('button',{name:'Discard receipt',exact:true}).click()
    const discarded=inbox.getByRole('region',{name:'Discarded receipts',exact:true})
    await discarded.getByRole('link',{name,exact:true}).waitFor()
    assert.equal(await active.getByRole('link',{name,exact:true}).count(),0)
    const kept=(await api(context,origin,'receipt-inbox')).receipts.find(r=>r.id===original.id)
    assert.equal(kept.disposition,'discarded');assert.equal(kept.lifecycle[0].reason,reason)
    assert.deepEqual(await (await context.request.get(origin+kept.downloadUrl)).body(),bytes)
    await discarded.scrollIntoViewIfNeeded();path=join(evidence,'capture-discarded-390.png');await page.screenshot({path,fullPage:true});shots.push({screen:'phone private history',viewport:width,path})
  }finally{await context.close()}
}

export async function assertRestoredInbox(context,origin,before){
  const after=(await api(context,origin,'receipt-inbox')).receipts,ordered=rows=>[...rows].sort((a,b)=>a.id.localeCompare(b.id))
  assert.deepEqual(ordered(after),ordered(before))
  for(const receipt of after){const response=await context.request.get(origin+receipt.downloadUrl);assert.equal(response.status(),200);assert.equal(hash(await response.body()),receipt.sha256)}
}

export async function assertHotelFolioUpload(browser,root,origin) {
  const { page, context } = await session(browser,root,origin,'employee',390)
  try {
    await page.goto(origin+'/app#/claims')
    const inbox = page.getByRole('region',{name:'Receipt inbox',exact:true})
    for (const ambiguous of [false,true]) {
      const name = ambiguous ? 'conflicting-stay.pdf' : 'two-night-stay.pdf'
      await inbox.getByLabel('Upload receipts',{exact:true}).setInputFiles({name,mimeType:'application/pdf',buffer:await hotelFolio({ambiguous})})
      const row = inbox.locator('.receipt-inbox-list > li').filter({has:page.getByRole('link',{name,exact:true})})
      await row.getByText(`Read ${name}`,{exact:true}).click()
      await row.getByText('Hotel folio read on upload.',{exact:!ambiguous}).waitFor()
      await row.getByRole('button',{name:'Show total on page 2',exact:true}).click()
      const evidence = row.getByRole('group',{name:'Receipt field evidence'})
      await evidence.getByText('Folio total $412.80',{exact:true}).waitFor()
      if (ambiguous) {
        await row.getByText('The folio shows conflicting stay totals',{exact:true}).waitFor()
        await row.getByRole('button',{name:'Show total on page 1',exact:true}).click()
        await evidence.getByText('Folio total $206.40',{exact:true}).waitFor()
      }
      await row.getByRole('button',{name:'Prepare expense from reviewed reading',exact:true}).click()
      assert.equal(await row.getByLabel('Paid to',{exact:true}).inputValue(),'Blake Street Hotel')
      assert.equal(await row.getByLabel('Expense date',{exact:true}).inputValue(),'2026-10-08')
      assert.equal(await row.getByLabel('Amount paid',{exact:true}).inputValue(),ambiguous ? '' : '412.80')
      const room = row.getByText('Room charges from the folio · 358.00',{exact:true})
      const tax = row.getByLabel('Lodging tax',{exact:true})
      if (ambiguous) {
        assert.equal(await room.count(), 0)
        assert.equal(await tax.inputValue(),'')
        await row.getByText('Correct receipt values',{exact:true}).click()
        await row.getByLabel('Correct total',{exact:true}).fill('412.80')
        await row.getByRole('button',{name:'Save receipt corrections',exact:true}).click()
        await row.getByText('Confirmed by you',{exact:false}).waitFor()
        assert.equal(await row.getByLabel('Amount paid',{exact:true}).inputValue(),'412.80')
      }
      await room.waitFor()
      assert.equal(await tax.inputValue(),'54.80')
    }
    await assertAccessible(page,'hotel folio upload and review')
    const original = inbox.locator('.receipt-inbox-list > li').filter({has:page.getByRole('link',{name:'two-night-stay.pdf',exact:true})})
    await original.getByLabel('Conversion rate',{exact:true}).fill('1.5')
    await original.getByLabel('Expense category',{exact:true}).selectOption({label:'Travel'})
    const saved = page.waitForResponse(response => response.url() === origin+'/api/coaster/expenses' && response.request().method() === 'POST')
    await original.getByRole('button',{name:'Add to report',exact:true}).click()
    const response = await saved
    assert.equal(response.status(), 200)
    const { id } = await response.json()
    const { items } = await api(context,origin,`claims/${id}`)
    const expense = items.find(item => item.merchant === 'Blake Street Hotel')
    assert.equal(expense.original_minor, 41280)
    assert.equal(expense.original_sales_tax_minor, 5480)
    assert.equal(expense.allocations[0].original_minor, 35800)
  } finally { await context.close() }
}
