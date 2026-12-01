import assert from 'node:assert/strict'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, expect } from '@playwright/test'
import { command, fresh, freePort, start } from '../browser-runtime.mjs'
import { api, inviteRestoredPerson, PEOPLE, session, setUp } from '../browser-journey.mjs'
import { assertAccessible } from '../browser-accessibility.mjs'
import { records, rows, tampered } from '../browser-archive.mjs'
import { receiptAddress } from '../fixtures/receipt-email.mjs'
import { confirmation, travelStatement } from '../fixtures/travelperk.mjs'

const ownerEmail = 'owner@harbourfinch.example'

function forwardedMail(message = {}) {
  // Miniflare's email event emulator requires a Message-ID.
  return Buffer.from(confirmation({ ...message, from: PEOPLE.employee }).toString().replace(
    'MIME-Version:', 'Message-ID: <travelperk-confirmation@dev.localhost>\r\nMIME-Version:',
  ))
}

async function forward(origin, raw) {
  const query = new URLSearchParams({ from: PEOPLE.employee, to: receiptAddress, format: 'json' })
  const response = await fetch(`${origin}/cdn-cgi/local/email?${query}`, { method: 'POST', body: raw })
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.equal(result.outcome, 'ok')
  assert.equal(result.rejectReason, undefined)
}

async function exactDownload(context, origin, path, original) {
  const response = await context.request.get(origin + path)
  assert.equal(response.status(), 200)
  assert.deepEqual(await response.body(), original)
}

export async function runTravelPerkJourney() {
  let root, destination, server, browser
  try {
    root = await fresh()
    const port = await freePort()
    await command(root, ['setup', '--owner-email', ownerEmail, '--port', String(port)])
    server = await start(root, port, { triggerHandlers: true })
    browser = await chromium.launch({
      headless: true, ...(process.env.COASTER_CHROMIUM ? { executablePath: process.env.COASTER_CHROMIUM } : {}), args: ['--no-sandbox'],
    })
    const { origin } = server
    const owner = await session(browser, root, origin, 'owner', 1440)
    await setUp(owner, origin)
    await api(owner.context, origin, 'settings/business', {
      name: 'Harbour & Finch Studio', currency: 'USD', timezone: 'America/Denver', perDiem: '', receiptThreshold: '',
    })
    await api(owner.context, origin, 'settings/receipt-email', { address: receiptAddress, consent: true })
    const category = (await api(owner.context, origin, 'state')).categories.find(c => c.name === 'Travel').id
    const statement = travelStatement(category, '1842', [
      '2026-10-07,2026-10-06,Denver Hotel,128.00,hotel',
      '2026-10-07,2026-10-06,Office Supplies,52.00,office',
    ])
    await api(owner.context, origin, 'statements/cards', { issuer: statement.issuer, last4: '1842', employee: PEOPLE.employee })
    const preview = await api(owner.context, origin, 'statements/preview', statement)
    const imported = await api(owner.context, origin, 'statements/commit', { ...statement, fingerprint: preview.fingerprint })
    await owner.context.close()

    const employee = await session(browser, root, origin, 'employee', 1440)
    const { page, context } = employee
    const original = forwardedMail()
    await forward(origin, original)
    const { proposals } = await api(context, origin, 'state')
    assert.equal(proposals.length, 1)
    const [proposed] = proposals
    const strip = page.getByRole('region', { name: 'Prepared for you' })
    await page.goto(origin + '/app#/claims')
    await page.reload()
    await strip.getByText('Review itinerary', { exact: true }).click()
    const sourceLink = await strip.getByRole('link', { name: 'Download forwarded confirmation' }).getAttribute('href')
    await exactDownload(context, origin, sourceLink, original)
    const cardLink = strip.getByRole('link', { name: /Denver Hotel/ })
    await expect(cardLink).toHaveAttribute('href', `/app#/claims/${imported.claims[0]}`)
    await expect(strip.getByText(/Office Supplies/)).toHaveCount(0)
    await expect(strip.getByText(/Denver, CO.*2026-10-06 to 2026-10-08/)).toBeVisible()
    await expect(strip.getByText(/GSA meals and incidentals.*230\.00/)).toBeVisible()
    await strip.getByText('Daily rates and provided meals', { exact: true }).click()
    await expect(strip.getByText(/\$92\.00 × 75%/)).toHaveCount(2)
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await assertAccessible(page, `TravelPerk review at ${width}px`)
    }
    await strip.getByRole('button', { name: 'Accept as draft' }).click()
    await expect(page.getByRole('heading', { name: 'Denver, CO trip' })).toBeVisible()
    await expect(page.getByText('TravelPerk itinerary', { exact: true })).toBeVisible()
    const accepted = (await api(context, origin, 'state')).proposals.find(p => p.id === proposed.id)
    const draft = await api(context, origin, `claims/${accepted.result_id}`)
    assert.deepEqual([draft.claim.status, draft.items[0].amount_minor, draft.trip.cardExpenses.length], ['draft', 23000, 1])
    await context.close()
    await server.close()
    server = null

    await command(root, ['export', '--output', 'exports/travelperk.rer'])
    const archive = join(root, 'exports/travelperk.rer')
    destination = await fresh()
    const destinationPort = await freePort()
    await command(destination, ['setup', '--owner-email', ownerEmail, '--port', String(destinationPort)])
    await mkdir(join(destination, 'exports'), { recursive: true })
    const corrupt = await tampered(archive, 'c_proposals', row => {
      row.payload = JSON.stringify({ ...JSON.parse(row.payload), sourceReceipt: 'wrong-source' })
    }, row => row.id === accepted.id)
    await writeFile(join(destination, 'exports/invalid.rer'), corrupt, { mode: 0o600 })
    const refusal = await command(destination, ['import', '--input', 'exports/invalid.rer', '--yes'], { expected: 4 })
    assert.match(refusal, /coaster_travelperk_evidence/)
    await copyFile(archive, join(destination, 'exports/travelperk.rer'))
    await command(destination, ['import', '--input', 'exports/travelperk.rer', '--yes'])
    await command(destination, ['export', '--output', 'exports/restored.rer'])
    assert.deepEqual(rows(await records(join(destination, 'exports/restored.rer'))), rows(await records(archive)))

    server = await start(destination, destinationPort, { triggerHandlers: true })
    const restoredOwner = await session(browser, destination, server.origin, 'owner', 1440)
    await inviteRestoredPerson(restoredOwner.context, server.origin, PEOPLE.employee)
    const restored = await session(browser, destination, server.origin, 'employee', 390)
    const recovered = await api(restored.context, server.origin, `claims/${accepted.result_id}`)
    assert.deepEqual(recovered.trip, draft.trip)
    await exactDownload(restored.context, server.origin, sourceLink, original)
    await forward(server.origin, forwardedMail({ subject: 'Fwd: Fwd: Your trip is confirmed' }))
    const state = await api(restored.context, server.origin, 'state')
    assert.deepEqual(state.proposals.map(p => [p.id, p.status]), [[accepted.id, 'accepted']])
    assert.deepEqual(state.claims.filter(c => c.prepared_by === 'TravelPerk trip').map(c => c.id), [accepted.result_id])
    console.log('TravelPerk review passed at 1440 and 390 px; CLI restore retained the trip, matching charges and original mail')
  } finally {
    await browser?.close()
    await server?.close()
    for (const directory of [root, destination]) {
      if (directory) await rm(directory, { recursive: true, force: true })
    }
  }
}
