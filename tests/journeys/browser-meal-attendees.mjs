import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { assertAccessible } from '../browser-accessibility.mjs'
import { records, rows } from '../browser-archive.mjs'
import { api, PEOPLE, session, setUp } from '../browser-journey.mjs'
import { command, fresh, freePort, start } from '../browser-runtime.mjs'

// CLAIM-007: a matched card meal asks for attendees, then the approver sees the saved answer.
export async function runMealAttendeesJourney() {
  const root = await fresh()
  let server, browser, restored
  try {
    const port = await freePort()
    await command(root, ['setup', '--owner-email', 'owner@harbourfinch.example', '--port', String(port)])
    server = await start(root, port)
    const { origin } = server
    browser = await chromium.launch({ args: ['--no-sandbox'] })
    const owner = await session(browser, root, origin, 'owner', 1440)
    await setUp(owner, origin)
    const admin = (path, body) => api(owner.context, origin, path, body)
    await admin('settings/members', { email: 'owner@harbourfinch.example', name: 'Harbour & Finch owner', employee: true })
    const credential = await admin('public-api/keys', { label: 'Meal expense read', scopes: ['expenses:read'] })
    await admin('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/Denver', receiptThreshold: '150' })
    const meals = (await admin('state')).categories.find(c => c.name === 'Meals')
    const issuer = 'Synthetic Card'
    await admin('statements/cards', { issuer, last4: '1008', employee: PEOPLE.employee })
    const rule = await admin('settings/card-matching')
    await admin('settings/card-matching', { version: rule.version, enabled: true, windowDays: 7, tipPercent: 20, fxPercent: 5 })

    for (const [width, date] of [[1440, '2026-10-07'], [390, '2026-11-07']]) {
      // Exercise an owner category limit on a draft and a finance rule on a returned claim.
      const returned = width === 390
      const limit = returned ? '' : '75'
      await admin('settings/categories', { id: meals.id, name: meals.name, accountCode: meals.account_code, taxCode: meals.tax_code, limit: '120', perPersonLimit: limit })
      const merchant = 'Union Station Grill', total = '101.95'
      const statement = {
        format: 'csv', name: `dinner-${width}.csv`, issuer, category: meals.id, costCentre: 'Client events',
        content: `Date,Merchant,Amount,Id\n${date},${merchant},${total},dinner-${width}\n`,
        mapping: { dateFormat: 'YYYY-MM-DD', sign: 'purchases-positive', postedDate: 'Date', description: 'Merchant', amount: 'Amount', transactionId: 'Id', wholeFileLast4: '1008' },
      }
      const preview = await admin('statements/preview', statement)
      const imported = await admin('statements/commit', { ...statement, fingerprint: preview.fingerprint })
      const [id] = imported.claims, claim = `claims/${id}`
      const { context, page } = await session(browser, root, origin, 'employee', width)
      const manager = await session(browser, root, origin, 'manager', width)
      const claimUrl = `${origin}/app#/claims/${id}`
      const detail = () => api(context, origin, claim)
      const confirmUrl = `${origin}/api/coaster/${claim}/items/attendees`
      const prompt = page.getByLabel(`Who attended the $101.95 meal at ${merchant}?`, { exact: true })
      const confirm = page.getByRole('button', { name: 'Confirm attendees', exact: true })
      const attendees = [{ kind: 'employee', name: 'Sam Taylor', email: PEOPLE.employee }, { kind: 'guest', name: 'Dana Kim' }, { kind: 'guest', name: 'Lee Park' }]
      const post = (who, data) => who.request.post(confirmUrl, { headers: { origin }, data })

      await page.goto(claimUrl)
      await expect(page.getByRole('region', { name: 'Expenses', exact: true })).toBeVisible()
      await expect(prompt).toHaveCount(0)
      const unmatched = await detail()
      const answer = { version: unmatched.claim.version, item: unmatched.items[0].id, attendees }
      assert.equal((await post(context, answer)).status(), 409, 'an unmatched charge cannot take an answer')
      if (returned) {
        const submitted = await api(context, origin, `${claim}/submit`, { version: unmatched.claim.version })
        await api(manager.context, origin, `${claim}/decision`, {
          version: submitted.version, revision: submitted.revision, decision: 'returned', reason: 'Please attach the dinner receipt and confirm who attended',
        })
        await admin('policy', { rules: [{ kind: 'attendee-limit', category: meals.id, limit: '75', hard: true }] })
      }

      await page.goto(`${origin}/app#/claims`)
      const inbox = page.getByRole('region', { name: 'Receipt inbox', exact: true })
      const name = `matched-dinner-${width}.png`
      const image = await readFile('tests/fixtures/receipts/bistro.png')
      await inbox.getByLabel('Upload receipts', { exact: true }).setInputFiles({ name, mimeType: 'image/png', buffer: Buffer.concat([image, Buffer.from(date)]) })
      const receipt = inbox.locator('.receipt-inbox-list > li').filter({ has: page.getByRole('link', { name, exact: true }) })
      await receipt.locator('summary').filter({ hasText: `Card matching for ${name}` }).click()
      await receipt.getByLabel('Receipt merchant', { exact: true }).fill(merchant)
      await receipt.getByLabel('Purchase date', { exact: true }).fill(date)
      await receipt.getByLabel('Receipt total', { exact: true }).fill(total)
      await receipt.getByRole('checkbox', { name: 'I understand when this receipt will be shared', exact: true }).check()
      const optedIn = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/card-match'))
      await receipt.getByRole('button', { name: 'Match to my card charge', exact: true }).click()
      assert.equal((await optedIn).status(), 200)
      assert.equal((await server.scheduled()).status, 200)

      await page.goto(claimUrl)
      await expect(prompt).toBeVisible()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      await assertAccessible(page, `matched meal attendee question at ${width}px`)
      const before = await detail()
      const current = { ...answer, version: before.claim.version }
      assert.equal((await post(context, answer)).status(), 409, 'a stale claim version cannot answer')
      assert.equal((await post(manager.context, current)).status(), 403, 'the approver cannot answer for the employee')
      assert.equal((await post(context, { ...current, attendees: [] })).status(), 400, 'an empty answer cannot close the question')
      assert.equal((await post(context, { ...current, attendees: [{ ...attendees[0], email: 'outside@another-company.example' }] })).status(), 400)
      const duplicate = { ...attendees[0], name: 'Sam T.', email: PEOPLE.employee.toUpperCase() }
      const repeated = await post(context, { ...current, attendees: [attendees[0], duplicate] })
      assert.equal(repeated.status(), 400, 'a repeated colleague cannot reduce the share')
      assert.deepEqual((await detail()).items[0], before.items[0], 'refused answers leave the question open and the item unchanged')

      await prompt.fill(`Sam Taylor <${PEOPLE.employee}>\nDana Kim\nLee Park`)
      await confirm.click()
      await expect(confirm).toHaveCount(0)
      const share = '$33.98 a person · under $75.00'
      const people = 'Attendees: Sam Taylor, Dana Kim (guest), Lee Park (guest)'
      await expect(page.getByText(share, { exact: true })).toBeVisible()
      await expect(page.getByText(people, { exact: true })).toBeVisible()
      const saved = await detail()
      assert.equal(saved.claim.version, before.claim.version + 1)
      assert.equal(saved.claim.total_minor, 0, 'the company-paid meal remains outside reimbursement')
      assert.deepEqual(saved.items[0], {
        ...before.items[0], attendees, needs_attendees: false,
        per_person: [{ category: 'Meals', people: 3, amount_minor: 10195, share_minor: 3398, limit_minor: 7500, over: false }],
      })
      assert.deepEqual(saved.exceptions, [])
      assert.equal((await post(context, { ...current, version: saved.claim.version })).status(), 409, 'a second answer cannot overwrite the first')

      if (returned) {
        const visible = await api(manager.context, origin, claim)
        assert.deepEqual(visible.items[0].attendees, [], 'the returned claim still shows the submitted attendee list to the approver')
        assert.deepEqual(visible.items[0].per_person, [], 'the returned claim still shows the submitted policy to the approver')
        assert.equal(visible.items[0].receipt_id, null)
        assert.ok(!JSON.stringify(visible).includes(saved.items[0].receipt_id), 'the unsubmitted receipt ID stays private, including in claim history')
        const publicExpense = await owner.context.request.get(`${origin}/api/coaster/public-api/v1/expenses/${current.item}`, {
          headers: { authorization: `Bearer ${credential.token}` },
        })
        assert.equal(publicExpense.status(), 200)
        const { attendees: visibleAttendees, receipt_id: visibleReceipt } = await publicExpense.json()
        assert.deepEqual([visibleAttendees, visibleReceipt], [[], null], 'the owner API omits the unsubmitted answer and receipt ID')
      }
      await page.getByRole('button', { name: returned ? 'Resubmit for approval' : 'Submit for approval', exact: true }).click()
      await expect(page.locator('.detail .badge', { hasText: 'Submitted' })).toBeVisible()
      await manager.page.goto(`${origin}/app#/approvals/${id}`)
      await expect(manager.page.getByText(people, { exact: true })).toBeVisible()
      await expect(manager.page.getByText(share, { exact: true })).toBeVisible()
      await expect(manager.page.getByRole('button', { name: 'Confirm attendees', exact: true })).toHaveCount(0)
      const approval = await api(manager.context, origin, claim)
      assert.deepEqual(approval.revisions.at(-1).snapshot.items[0].attendees, attendees)
      if (returned) assert.deepEqual(approval.revisions[0].snapshot.items[0].attendees, [], 'resubmission preserves the original revision')
      await context.close()
      await manager.context.close()
    }
    await browser.close()
    browser = undefined
    await server.close()
    server = undefined
    await command(root, ['export', '--output', 'exports/meals.rer'])
    restored = await fresh()
    const restorePort = await freePort()
    await command(restored, ['setup', '--owner-email', 'owner@harbourfinch.example', '--port', String(restorePort)])
    await mkdir(join(restored, 'exports'), { recursive: true })
    await copyFile(join(root, 'exports/meals.rer'), join(restored, 'exports/meals.rer'))
    await command(restored, ['import', '--input', 'exports/meals.rer', '--yes'])
    await command(restored, ['export', '--output', 'exports/restored.rer'])
    const before = rows(await records(join(root, 'exports/meals.rer')))
    const after = rows(await records(join(restored, 'exports/restored.rer')))
    for (const [table, count] of [['c_items', 2], ['c_revisions', 3], ['c_receipts', 2]]) {
      const exported = before.filter(entry => entry.table === table)
      assert.equal(exported.length, count, `the source archive includes all ${table} rows`)
      assert.deepEqual(after.filter(entry => entry.table === table), exported, `${table} round-trips with the attendee answers and matching evidence`)
    }
    console.log('CLAIM-007 matched meal attendee confirmation, approver handoff and archive round trip passed at 1440px and 390px')
  } finally {
    await browser?.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
    if (restored) await rm(restored, { recursive: true, force: true })
  }
}
