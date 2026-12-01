import assert from 'node:assert/strict'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, expect } from '@playwright/test'
import { assertAccessible } from './browser-accessibility.mjs'
import { records, rows } from './browser-archive.mjs'
import { validateCoasterArchive } from '../scripts/installer/portability.mjs'
import { command, fresh } from './browser-runtime.mjs'
import { harness } from './harness.mjs'
import { payrollBrowserRuntime } from './payroll-browser-runtime.mjs'

export async function paymentRecoveryJourney() {
  let root, destination, browser, h
  try {
    root = await fresh()
    h = await harness({ persistencePath: join(root, '.wrangler/state/v3'), databaseId: 'local-foundation-only' })
    await h.post('settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/New_York' })
    const { id: category } = await h.post('settings/categories', { name: 'Travel', accountCode: '6200', taxCode: 'NONE' })
    const approver = 'priya@harbourfinch.example', employee = 'sam@harbourfinch.example'
    const manager = await h.person(approver, { manager: true })
    const samCookie = await h.person(employee, { employee: true }, approver)
    const morganCookie = await h.person('morgan@harbourfinch.example', { finance: true }, approver)
    const approve = async (cookie, title, amount) => {
      let claim = await h.post('claims', { title }, cookie)
      const path = `claims/${claim.id}`
      claim = await h.post(path + '/items', { version: claim.version, kind: 'receipt', date: '2026-10-06', merchant: title, amount, allocations: [{ category }] }, cookie)
      claim = await h.post(path + '/submit', { version: claim.version }, cookie)
      return h.post(path + '/decision', { version: claim.version, revision: claim.revision, decision: 'approved' }, manager)
    }
    const sam = await approve(samCookie, 'Sam’s train', '20.70')
    const morgan = await approve(morganCookie, 'Morgan’s train', '30.12')
    let batch = await h.post('batches', { claims: [sam.id, morgan.id] })
    const batchPath = `batches/${batch.id}`
    batch = await h.post(batchPath + '/approve', { version: batch.version, expectedTotal: 5082 })
    await h.paid(batch.id, batch.version, { reference: 'ACH-RB-ORIGINAL', paidOn: '2026-10-08' })

    const attach = await payrollBrowserRuntime()
    const executablePath = process.env.CHROMIUM_PATH || process.env.COASTER_CHROMIUM
    browser = await chromium.launch({ headless: true, executablePath, args: ['--no-sandbox'] })
    const finance = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
    const claimant = await browser.newContext({ viewport: { width: 390, height: 1000 } })
    await attach(finance, { ...h, owner: morganCookie })
    await attach(claimant, { ...h, owner: samCookie })
    const page = await finance.newPage(), claimPage = await claimant.newPage()
    await page.goto(h.origin + '/app#/' + batchPath)
    const reimbursements = page.getByRole('region', { name: 'Reimbursements', exact: true })
    const samRow = reimbursements.getByRole('row', { name: /sam/ })
    const morganRow = reimbursements.getByRole('row', { name: /morgan/ })
    await reimbursements.getByText('Report a bank return', { exact: true }).click()
    await reimbursements.getByLabel('Employee', { exact: true }).selectOption(employee)
    await reimbursements.getByLabel('Bank return reason').selectOption('R03')
    await reimbursements.getByLabel('Returned on').fill('2026-10-09')
    await assertAccessible(page, 'record a bank return')
    await reimbursements.getByRole('button', { name: 'Record bank return' }).click()
    await expect(samRow).toContainText('Returned · $20.70 due')
    await expect(morganRow.getByRole('cell', { name: 'Paid', exact: true })).toBeVisible()

    await claimPage.goto(h.origin + `/app#/claims/${sam.id}`)
    const claimPayment = claimPage.getByRole('region', { name: 'Reimbursement', exact: true })
    await expect(claimPayment).toContainText('R03 · The bank could not find the account')
    await expect(claimPayment).toContainText('$20.70 due')
    assert.equal(await claimPage.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await assertAccessible(claimPage, 'returned reimbursement on a phone')

    await page.setViewportSize({ width: 390, height: 1000 })
    await reimbursements.getByText('Record a replacement for sam', { exact: true }).click()
    await reimbursements.getByLabel('Replacement payment reference').fill('ACH-SAM-REPLACEMENT')
    await reimbursements.getByLabel('Replacement paid on').fill('2026-10-12')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await assertAccessible(page, 'record a replacement payment on a phone')
    await reimbursements.getByRole('button', { name: 'Record replacement payment' }).click()
    await expect(samRow).toContainText('Replacement paid')
    await expect(morganRow.getByRole('cell', { name: 'Paid', exact: true })).toBeVisible()
    await claimPage.reload()
    await expect(claimPayment).toContainText('Replacement of $20.70 paid')
    await expect(claimPayment).toContainText('ACH-SAM-REPLACEMENT')
    await expect(claimPayment).toContainText('ACH-RB-ORIGINAL')
    const claimPath = `claims/${sam.id}`
    const originalClaim = await h.get(claimPath, samCookie)
    const originalBatch = await h.get(batchPath, morganCookie)
    await Promise.all([finance.close(), claimant.close()])
    await h.close(); h = undefined

    await command(root, ['export', '--output', 'exports/recovery.rer'])
    const archive = join(root, 'exports/recovery.rer')
    const saved = await records(archive)
    const exported = rows(saved)
    const events = exported
      .filter(item => item.table === 'c_events' && item.row.action.startsWith('reimbursement-'))
      .map(item => item.row).sort((a, b) => a.seq - b.seq)
    assert.deepEqual(events.map(line => line.action), ['reimbursement-returned', 'reimbursement-replaced'])
    for (const [action, detail, code] of [
      ['reimbursement-replaced', { amountMinor: 1 }, 'reimbursement_recovery'],
      ['reimbursement-returned', { reason: 'The account is closed' }, 'reimbursement_return'],
    ]) {
      const corrupt = structuredClone(exported)
      const event = corrupt.find(item => item.table === 'c_events' && item.row.action === action).row
      event.detail = JSON.stringify({ ...JSON.parse(event.detail), ...detail })
      const read = async table => corrupt.filter(item => item.table === table).map(item => item.row)
      await assert.rejects(() => validateCoasterArchive(read, saved[0]), { code: `coaster_${code}` })
    }

    destination = await fresh()
    await mkdir(join(destination, 'exports'), { recursive: true })
    await copyFile(archive, join(destination, 'exports/recovery.rer'))
    await command(destination, ['import', '--input', 'exports/recovery.rer', '--yes'])
    await command(destination, ['export', '--output', 'exports/restored.rer'])
    assert.deepEqual(rows(await records(join(destination, 'exports/restored.rer'))), exported, 'all portable rows and numbered payment history survive')

    h = await harness({ existingDatabase: true, persistencePath: join(destination, '.wrangler/state/v3'), databaseId: 'local-foundation-only' })
    await h.post('settings/members/invite', { email: employee })
    const restoredSam = await h.confirmMail(employee)
    assert.deepEqual(await h.get(claimPath, restoredSam), originalClaim)
    assert.deepEqual(await h.get(batchPath), originalBatch)
    await h.post(batchPath + '/replacement', { version: originalBatch.batch.version, employee, reference: 'ACH-ANOTHER-REPLACEMENT', paidOn: '2026-10-12' }, h.owner, 409)
    const restoredContext = await browser.newContext({ viewport: { width: 390, height: 1000 } })
    await attach(restoredContext, { ...h, owner: restoredSam })
    const restoredClaim = await restoredContext.newPage()
    await restoredClaim.goto(h.origin + '/app#/' + claimPath)
    await expect(restoredClaim.getByRole('region', { name: 'Reimbursement', exact: true })).toContainText('Replacement of $20.70 paid')
    console.log('Payment recovery browser journey and CLI round-trip passed')
  } finally {
    await browser?.close()
    await h?.close()
    for (const path of [root, destination]) if (path) await rm(path, { recursive: true, force: true })
  }
}
