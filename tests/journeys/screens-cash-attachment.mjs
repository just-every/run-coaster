import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { api, session } from '../browser-journey.mjs'

/** CAPTURE-004: the same save completes a cash reservation or opens a new draft with its original. */
export async function createExpenseJourney(browser, root, origin, evidence, shots, store) {
  for (const width of [1440, 390]) {
    const employee = await session(browser, root, origin, 'employee', width)
    try {
      const cash = width === 1440
      const name = cash ? 'cash-receipt.png' : 'counter-receipt.png'
      const bytes = await readFile(cash ? 'tests/fixtures/receipts/bistro.png' : 'tests/fixtures/receipts/reader/synthetic-coaster-1001.png')
      await employee.page.goto(origin + '/app#/claims')
      const inbox = employee.page.getByRole('region', { name: 'Receipt inbox', exact: true })
      if (!cash) await inbox.getByLabel('Upload receipts').setInputFiles({ name, mimeType: 'image/png', buffer: bytes })
      const card = inbox.locator('.receipt-inbox-list > li').filter({ has: employee.page.getByRole('link', { name, exact: true }) })
      await card.getByText(`Create an expense from ${name}`, { exact: true }).click()
      const original = (await api(employee.context, origin, 'receipt-inbox')).receipts.find(r => r.name === name)
      const before = (await api(employee.context, origin, 'state')).claims
      const reservation = original.cashDraft?.claim_id
      assert.equal(Boolean(reservation), cash)
      const form = card.locator('form').filter({ has: employee.page.getByLabel('Paid to', { exact: true }) })
      const date = form.getByLabel('Expense date', { exact: true })
      if (cash) assert.equal(await date.inputValue(), original.cashDraft.expense_date)
      else await date.fill('2026-10-20')
      const merchant = cash ? 'Harbour View Bistro' : 'Harbour Counter'
      await form.getByLabel('Paid to', { exact: true }).fill(merchant)
      await form.getByLabel('Expense category', { exact: true }).selectOption({ label: 'Meals' })
      await form.getByLabel('Store location', { exact: true }).selectOption({ label: 'Uptown' })
      assert.equal(await form.locator('input[type=file]').count(), 0, 'the form reuses the inbox original')
      await card.getByText('Approvers and finance can see this receipt once the expense is submitted.', { exact: false }).waitFor()
      const path = join(evidence, `receipt-expense-form-${width}.png`)
      await card.scrollIntoViewIfNeeded(); await card.screenshot({ path }); shots.push({ path, width })
      const endpoint = `/api/coaster/receipt-inbox/${original.id}/expense`
      const save = form.getByRole('button', { name: 'Save draft expense', exact: true })
      const waitForSave = () => employee.page.waitForResponse(response => new URL(response.url()).pathname === endpoint && response.request().method() === 'POST')
      const amount = form.getByLabel('Amount paid', { exact: true })
      await amount.fill('0')
      const refused = waitForSave()
      await save.click()
      assert.equal((await refused).status(), 400)
      await form.getByRole('alert').waitFor()
      assert.deepEqual((await api(employee.context, origin, 'state')).claims, before)
      if (cash) assert.deepEqual((await api(employee.context, origin, `claims/${reservation}`)).items, [])
      await amount.fill('64.50')
      const saved = waitForSave()
      await save.click()
      const result = await saved
      assert.equal(result.status(), 200, await result.text())
      const claim = await result.json()
      if (cash) assert.equal(claim.id, reservation)
      await employee.page.waitForURL(origin + `/app#/claims/${claim.id}`)
      await employee.page.getByRole('link', { name: `Open receipt ${name}`, exact: true }).waitFor()

      const replay = await employee.context.request.post(origin + endpoint, { headers: { origin }, data: result.request().postDataJSON() })
      assert.equal(replay.status(), 409)
      const detail = await api(employee.context, origin, `claims/${claim.id}`)
      assert.equal(detail.claim.status, 'draft')
      assert.equal(detail.claim.total_minor, 6450)
      assert.equal(detail.items.length, 1, 'save and replay leave one expense')
      assert.equal(detail.receipts.length, 1, 'save and replay leave one claim receipt alias')
      const [item] = detail.items
      assert.deepEqual(item.coding, { [store.dimension]: store.value })
      assert.equal(item.merchant, merchant)
      assert.equal(item.spent_on, cash ? original.cashDraft.expense_date : '2026-10-20')
      assert.equal(item.receipt_sha256, createHash('sha256').update(bytes).digest('hex'))
      assert.equal(item.receipt_sha256, original.sha256)
      const downloaded = await employee.context.request.get(origin + `/api/coaster/receipts/${item.receipt_id}`)
      assert.equal(downloaded.status(), 200)
      assert.deepEqual(await downloaded.body(), bytes)
      const after = (await api(employee.context, origin, 'receipt-inbox')).receipts.find(r => r.id === original.id)
      assert.equal(after.attachment.itemId, item.id)
      assert.deepEqual(after.lifecycle.map(event => event.kind), ['attached'])
      assert.equal((await api(employee.context, origin, 'state')).claims.length, before.length + (cash ? 0 : 1))
      const owner = await session(browser, root, origin, 'owner', width)
      try {
        const privateDraft = await owner.context.request.get(origin + `/api/coaster/claims/${claim.id}`)
        assert.equal(privateDraft.status(), 403)
        for (const query of [merchant, name, original.sha256]) {
          assert.deepEqual((await api(owner.context, origin, `history?q=${encodeURIComponent(query)}`)).lines, [])
        }
      } finally { await owner.context.close() }
    } finally { await employee.context.close() }
  }
}

/** CAPTURE-004: manual detach and reattach still work on the completed cash draft. */
export async function attachmentJourney(browser,root,origin,evidence,shots,siteOrigin) {
  for(const width of [1440,390]) {
    const employee=await session(browser,root,origin,'employee',width)
    try {
      const receipt=(await api(employee.context,origin,'receipt-inbox')).receipts.find(r=>r.cashDraft)
      let detail=await api(employee.context,origin,`claims/${receipt.cashDraft.claim_id}`)
      await employee.page.goto(origin+'/app#/claims')
      const card=employee.page.getByRole('region',{name:'Receipt inbox',exact:true}).locator('.receipt-inbox-list > li').filter({has:employee.page.getByRole('link',{name:receipt.name,exact:true})})
      if (receipt.attachment) {
        await card.getByText(`Detach ${receipt.name}`, { exact: true }).click()
        await card.getByRole('button', { name: 'Detach receipt', exact: true }).click()
      }
      await card.getByText(`Attach ${receipt.name} to an expense`,{exact:true}).click()
      await card.getByLabel('Claim',{exact:true}).selectOption(detail.claim.id)
      await card.getByLabel('Expense',{exact:true}).selectOption(detail.items[0].id)
      await card.getByText('Approvers and finance can see this receipt once the expense is submitted.',{exact:true}).waitFor()
      await card.scrollIntoViewIfNeeded()
      let path=join(evidence,`attach-notice-${width}.png`);await employee.page.screenshot({path});shots.push({path,width})
      await card.getByRole('button',{name:'Attach receipt',exact:true}).click()
      await card.getByText(/^Attached to/).waitFor()
      detail=await api(employee.context,origin,`claims/${detail.claim.id}`)
      assert.equal(detail.items[0].receipt_sha256,receipt.sha256)
      const downloaded=await employee.context.request.get(origin+`/api/coaster/receipts/${detail.items[0].receipt_id}`)
      assert.equal(downloaded.status(),200);assert.equal((await downloaded.body()).length,receipt.size)
      await card.scrollIntoViewIfNeeded();path=join(evidence,`attached-${width}.png`);await employee.page.screenshot({path});shots.push({path,width})
      await card.getByText(/^Attached to/).getByRole('link').click()
      await employee.page.getByRole('link',{name:`Open receipt ${receipt.name}`,exact:true}).waitFor()
      path=join(evidence,`claim-receipt-${width}.png`);await employee.page.screenshot({path,fullPage:true});shots.push({path,width})
      await employee.page.getByRole('link',{name:'Back to claims',exact:true}).click()
      await card.getByText(`Detach ${receipt.name}`,{exact:true}).click()
      await card.getByRole('button',{name:'Detach receipt',exact:true}).click()
      await card.getByText(`Attach ${receipt.name} to an expense`,{exact:true}).waitFor()
      assert.equal((await api(employee.context,origin,`claims/${detail.claim.id}`)).items[0].receipt_id,null)
      await card.getByText('Private receipt history',{exact:true}).click()
      await card.scrollIntoViewIfNeeded();path=join(evidence,`detached-${width}.png`);await card.screenshot({path});shots.push({path,width})
      if(width===390) {
        await card.getByText(`Attach ${receipt.name} to an expense`,{exact:true}).click()
        await card.getByLabel('Claim',{exact:true}).selectOption(detail.claim.id)
        await card.getByLabel('Expense',{exact:true}).selectOption(detail.items[0].id)
        await card.getByRole('button',{name:'Attach receipt',exact:true}).click()
        await card.getByText(/^Attached to/).waitFor()
      }
      assert.equal(await employee.page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
      await employee.page.goto(siteOrigin+'/docs/claims')
      await employee.page.getByText('Inbox originals keep their 10 MB limit and are stored once.',{exact:false}).waitFor()
      const docPath=join(evidence,`attachment-help-${width}.png`);await employee.page.screenshot({path:docPath,fullPage:true});shots.push({path:docPath,width})
    } finally {await employee.context.close()}
  }
}

/** Native cash-window confirmation and scheduled draft screens at both widths. */
export async function cashWindowJourney(browser, root, origin, evidence, shots, schedule) {
  for (const width of [1440,390]) {
    const owner=await session(browser,root,origin,'owner',width)
    try {
      await owner.page.goto(origin+'/app#/settings')
      const section=owner.page.getByRole('region',{name:'Cash receipt draft window',exact:true})
      await section.getByLabel('Cash draft window (days)',{exact:true}).fill('1')
      await section.getByRole('button',{name:'Review cash draft window',exact:true}).click()
      await section.getByText('1 existing older unattached receipts will become eligible. Receipts are checked again before each draft opens.',{exact:true}).waitFor()
      await section.scrollIntoViewIfNeeded()
      assert.equal(await owner.page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
      let path=join(evidence,`cash-window-confirm-${width}.png`)
      await owner.page.screenshot({path});shots.push({screen:'CAPTURE-004 finance confirms older-original count',viewport:width,path})
      const saved=owner.page.waitForResponse(response=>new URL(response.url()).pathname==='/api/coaster/settings/cash-draft-window'&&response.request().method()==='POST')
      await section.getByRole('button',{name:'Confirm cash draft window',exact:true}).click()
      assert.equal((await saved).status(),200,'the setting is committed before the scheduled delivery')
      await section.getByText('Current window: 1 days',{exact:true}).waitFor()
    } finally {await owner.context.close()}
  }
  // Vite's documented local scheduled-handler door calls the unchanged production hourly handler.
  assert.equal((await fetch(origin+'/cdn-cgi/handler/scheduled')).status,404,'the app listener keeps runtime triggers private')
  const scheduled=await schedule()
  assert.equal(scheduled.status,200,await scheduled.text())
  for(const width of [1440,390]) {
    const employee=await session(browser,root,origin,'employee',width)
    try {
      const originals=(await api(employee.context,origin,'receipt-inbox')).receipts
      const drafts=originals.filter(r=>r.cashDraft)
      assert.equal(drafts.length,1)
      const detail=await api(employee.context,origin,`claims/${drafts[0].cashDraft.claim_id}`)
      assert.equal(detail.claim.status,'draft');assert.deepEqual(detail.items,[])
      await employee.page.goto(origin+'/app#/claims')
      const pending=employee.page.getByText(/Cash draft · needs details · expense date/)
      await pending.waitFor();await pending.scrollIntoViewIfNeeded()
      assert.equal(await employee.page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
      const path=join(evidence,`cash-draft-inbox-${width}.png`)
      await employee.page.screenshot({path});shots.push({screen:'CAPTURE-004 private needs-details draft',viewport:width,path})
      await pending.getByRole('link',{name:'Open draft claim'}).click()
      await employee.page.getByRole('button',{name:'Add expense',exact:true}).waitFor()
    } finally {await employee.context.close()}
  }
}
