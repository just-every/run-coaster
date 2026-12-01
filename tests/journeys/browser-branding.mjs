import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { api, session, setUp } from '../browser-journey.mjs'
import { command, fresh, freePort, start } from '../browser-runtime.mjs'

export async function brandingJourney() {
  const root = await fresh()
  const name = 'Harbour & Finch Studio Expenses'
  const output = resolve(process.env.COASTER_EVIDENCE ?? '.cache/coaster-browser-proof')
  let browser, server
  try {
    const port = await freePort()
    const answers = join(root, 'branding-answers.json')
    await writeFile(answers, JSON.stringify({ APP_NAME: name, PRIMARY_COLOR: '#1E9E3A',
      OWNER_EMAIL: 'owner@harbourfinch.example' }), { mode: 0o600 })
    try { await command(root, ['setup', '--answers', 'branding-answers.json', '--port', String(port), '--non-interactive']) }
    finally { await rm(answers, { force: true }) }
    await command(root, ['build'])
    server = await start(root, port)
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--use-mock-keychain', '--password-store=basic'] })
    await mkdir(output, { recursive: true })

    for (const width of [1440, 390]) {
      const signedOut = await browser.newContext({ viewport: { width, height: 1000 } })
      const signIn = await signedOut.newPage()
      await signIn.goto(server.origin + '/signin')
      const signInName = await signIn.locator('main [data-rer-name]').textContent()
      await signedOut.close()

      const owner = await session(browser, root, server.origin, 'owner', width, name)
      const { context, page } = owner
      if (width === 1440) {
        await setUp(owner, server.origin)
        await api(context, server.origin, 'claims', { title: 'November client site visits' })
      }
      await page.goto(server.origin + '/app#/claims')
      const wordmark = page.locator(width === 1440 ? '.rail .brand-name' : '.topbar .brand-name')
      await wordmark.waitFor({ state: 'visible' })
      assert.deepEqual([signInName, await wordmark.textContent(), await page.title()], [name, name, name])
      await page.evaluate(() => document.fonts.ready)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await page.screenshot({ path: join(output, `coaster-signed-in-${width}.png`), fullPage: true })
      await context.close()
    }
    console.log('PASS signed-in setup branding at 1440 and 390')
  } finally {
    await browser?.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
}
