import assert from 'node:assert/strict'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, expect } from '@playwright/test'
import { assertAccessible } from './browser-accessibility.mjs'
import { records, rows, tampered } from './browser-archive.mjs'
import { command, freePort, fresh, start } from './browser-runtime.mjs'
import { api, inviteRestoredPerson, PEOPLE, session } from './browser-journey.mjs'

export async function paymentRecoveryJourney() {
  let root, destination, browser, server
  const ownerEmail = 'owner@harbourfinch.example'
  try {
    root = await fresh()
    const port = await freePort()
    await command(root, ['setup', '--owner-email', ownerEmail, '--port', String(port)])
    server = await start(root, port)
    const { origin } = server
    const executablePath = process.env.CHROMIUM_PATH || process.env.COASTER_CHROMIUM
    browser = await chromium.launch({ headless: true, executablePath, args: ['--no-sandbox'] })
    const owner = await session(browser, root, origin, 'owner', 1440)
    await api(owner.context, origin, 'settings/business', { name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/New_York' })
    const { id: category } = await api(owner.context, origin, 'settings/categories', { name: 'Travel', accountCode: '6200', taxCode: 'NONE' })
    for (const person of [
      { email: PEOPLE.manager, name: 'Priya Nair', manager: true },
      { email: PEOPLE.employee, name: 'Sam Taylor', employee: true, approver: PEOPLE.manager },
      { email: PEOPLE.finance, name: 'Morgan Lee', finance: true, approver: PEOPLE.manager },
    ]) {
      await api(owner.context, origin, 'settings/members', person)
      await api(owner.context, origin, 'settings/members/invite', { email: person.email })
    }
    const manager = await session(browser, root, origin, 'manager', 1440)
    const claimant = await session(browser, root, origin, 'employee', 390)
    const finance = await session(browser, root, origin, 'finance', 1440)
    const approve = async ({ context }, title, amount) => {
      let claim = await api(context, origin, 'claims', { title })
      const path = `claims/${claim.id}`
      claim = await api(context, origin, path + '/items', { version: claim.version, kind: 'receipt', date: '2026-10-06', merchant: title, amount, allocations: [{ category }] })
      claim = await api(context, origin, path + '/submit', { version: claim.version })
      return api(manager.context, origin, path + '/decision', { version: claim.version, revision: claim.revision, decision: 'approved' })
    }
    const sam = await approve(claimant, 'Sam’s train', '20.70')
    const morgan = await approve(finance, 'Morgan’s train', '30.12')
    let batch = await api(owner.context, origin, 'batches', { claims: [sam.id, morgan.id] })
    const batchPath = `batches/${batch.id}`
    const claimPath = `claims/${sam.id}`
    batch = await api(owner.context, origin, batchPath + '/approve', { version: batch.version, expectedTotal: 5082 })
    batch = await api(owner.context, origin, batchPath + '/release', { version: batch.version })
    await api(owner.context, origin, batchPath + '/paid', { version: batch.version, reference: 'ACH-RB-ORIGINAL', paidOn: '2026-10-08' })

    const { page } = finance, claimPage = claimant.page
    await page.goto(origin + '/app#/' + batchPath)
    const reimbursements = page.getByRole('region', { name: 'Reimbursements', exact: true })
    const samRow = reimbursements.getByRole('row', { name: /Sam Taylor/ })
    const morganRow = reimbursements.getByRole('row', { name: /Morgan Lee/ })
    await reimbursements.getByText('Report a bank return', { exact: true }).click()
    await reimbursements.getByLabel('Employee', { exact: true }).selectOption(PEOPLE.employee)
    await reimbursements.getByLabel('Bank return reason').selectOption('R03')
    await reimbursements.getByLabel('Returned on').fill('2026-10-09')
    await assertAccessible(page, 'record a bank return')
    await reimbursements.getByRole('button', { name: 'Record bank return' }).click()
    await expect(samRow).toContainText('Returned · $20.70 due')
    await expect(morganRow.getByRole('cell', { name: 'Paid', exact: true })).toBeVisible()

    await claimPage.goto(origin + '/app#/' + claimPath)
    const claimPayment = claimPage.getByRole('region', { name: 'Reimbursement', exact: true })
    await expect(claimPayment).toContainText('R03 · The bank could not find the account')
    await expect(claimPayment).toContainText('$20.70 due')
    assert.equal(await claimPage.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await assertAccessible(claimPage, 'returned reimbursement on a phone')

    await page.setViewportSize({ width: 390, height: 1000 })
    await reimbursements.getByText('Record a replacement for Sam Taylor', { exact: true }).click()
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
    const originalClaim = await api(claimant.context, origin, claimPath)
    const originalBatch = await api(finance.context, origin, batchPath)
    await server.close(); server = undefined

    await command(root, ['export', '--output', 'exports/recovery.rer'])
    const archive = join(root, 'exports/recovery.rer')
    const exported = rows(await records(archive))
    const events = exported
      .filter(item => item.table === 'c_events' && item.row.action.startsWith('reimbursement-'))
      .map(item => item.row).sort((a, b) => a.seq - b.seq)
    assert.deepEqual(events.map(line => line.action), ['reimbursement-returned', 'reimbursement-replaced'])
    destination = await fresh()
    const restoredPort = await freePort()
    await command(destination, ['setup', '--owner-email', ownerEmail, '--port', String(restoredPort)])
    await mkdir(join(destination, 'exports'), { recursive: true })
    await command(destination, ['export', '--output', 'exports/before.rer'])
    for (const [action, detail, code] of [
      ['reimbursement-replaced', { amountMinor: 1 }, 'reimbursement_recovery'],
      ['reimbursement-returned', { reason: 'The account is closed' }, 'reimbursement_return'],
    ]) {
      const corrupt = await tampered(archive, 'c_events', row => {
        row.detail = JSON.stringify({ ...JSON.parse(row.detail), ...detail })
      }, row => row.action === action)
      await writeFile(join(destination, 'exports/invalid.rer'), corrupt, { mode: 0o600 })
      assert.match(await command(destination, ['import', '--input', 'exports/invalid.rer', '--yes'], { expected: 4 }), new RegExp(`coaster_${code}`))
    }
    await command(destination, ['export', '--output', 'exports/after-refusals.rer'])
    assert.deepEqual(rows(await records(join(destination, 'exports/after-refusals.rer'))), rows(await records(join(destination, 'exports/before.rer'))))
    await copyFile(archive, join(destination, 'exports/recovery.rer'))
    await command(destination, ['import', '--input', 'exports/recovery.rer', '--yes'])
    await command(destination, ['export', '--output', 'exports/restored.rer'])
    assert.deepEqual(rows(await records(join(destination, 'exports/restored.rer'))), exported, 'all portable rows and numbered payment history survive')

    await command(destination, ['setup', '--owner-email', ownerEmail, '--port', String(restoredPort)])
    server = await start(destination, restoredPort)
    const restoredOwner = await session(browser, destination, server.origin, 'owner', 1440)
    await inviteRestoredPerson(restoredOwner.context, server.origin, PEOPLE.employee)
    const restoredClaimant = await session(browser, destination, server.origin, 'employee', 390)
    assert.deepEqual(await api(restoredClaimant.context, server.origin, claimPath), originalClaim)
    assert.deepEqual(await api(restoredOwner.context, server.origin, batchPath), originalBatch)
    await restoredClaimant.page.goto(server.origin + '/app#/' + claimPath)
    await expect(restoredClaimant.page.getByRole('region', { name: 'Reimbursement', exact: true })).toContainText('Replacement of $20.70 paid')
    console.log('Payment recovery browser journey and CLI round-trip passed')
  } finally {
    await browser?.close()
    await server?.close()
    for (const path of [root, destination]) if (path) await rm(path, { recursive: true, force: true })
  }
}
