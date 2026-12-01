import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chromium } from '@playwright/test'
import { api, PEOPLE, session, setUp } from './browser-journey.mjs'
import { freePort, start } from './browser-runtime.mjs'

export async function runEmailApprovalJourney() {
  const root = process.cwd(), port = await freePort()
  const secret = () => randomBytes(32).toString('hex')
  const token = secret()
  let server, browser
  try {
    server = await start(root, port, { fixtureBindings: { AUTH_LOCAL: 'true', OWNER_EMAIL: 'owner@harbourfinch.example',
      SETUP_TOKEN: token, SESSION_SECRET: secret(), INSTALLATION_KEY: secret() } })
    const { origin, messages } = server
    const bootstrap = await fetch(origin + '/auth/bootstrap', { method: 'POST', redirect: 'manual',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ token, displayName: 'Rose Owner' }) })
    assert.equal(bootstrap.status, 303)
    const executablePath = process.env.CHROMIUM_PATH || process.env.COASTER_CHROMIUM
    browser = await chromium.launch({ headless: true, executablePath, args: ['--no-sandbox'] })
    const owner = await session(browser, root, origin, 'owner', 1440)
    await setUp(owner, origin)
    await api(owner.context, origin, 'settings/reminders', { days: '1', quietFrom: '0', quietUntil: '0', escalateAfter: '' })
    const employee = await session(browser, root, origin, 'employee', 390)
    const category = (await api(employee.context, origin, 'state')).categories.find(c => c.name === 'Meals')
    const title = 'Client dinner from email', explanation = 'Extra seats for the visiting team'
    let claim = await api(employee.context, origin, 'claims', { title })
    claim = await api(employee.context, origin, `claims/${claim.id}/items`, {
      version: claim.version, kind: 'receipt', merchant: 'Sydney Bistro', date: '2026-06-17',
      amount: '130.00', allocations: [{ category: category.id, description: 'Client meal', costCentre: 'Field Sales' }], explanation,
    })
    claim = await api(employee.context, origin, `claims/${claim.id}/submit`, { version: claim.version })
    const find = () => messages.findLast(message => message.to.includes(PEOPLE.manager) && message.subject.startsWith('Reminder: Decide '))
    const date = new Date()
    date.setUTCHours(1, 17, 0, 0)
    for (let i = 0; i < 7 && !find(); i++) {
      await server.scheduled(date.getTime())
      date.setUTCDate(date.getUTCDate() + 1)
    }
    const mail = find()
    assert.ok(mail, 'the assigned manager receives the reminder')
    const url = mail.text.match(/https?:\/\/[^\s]+/)[0]

    const context = await browser.newContext({ viewport: { width: 390, height: 900 } })
    const page = await context.newPage()
    await page.goto(url)
    const signInLink = page.getByRole('link', { name: 'Sign in (opens a new tab)' })
    await signInLink.waitFor()
    const popup = context.waitForEvent('page')
    await signInLink.click()
    const signin = await popup
    const email = signin.getByLabel('Email', { exact: true })
    await email.fill(PEOPLE.manager)
    await signin.getByRole('button', { name: 'Email a sign-in link' }).click()
    await signin.getByRole('status').filter({ hasText: 'a sign-in link is on its way' }).waitFor()
    const signInMail = messages.findLast(message => message.to.includes(PEOPLE.manager) && /\/auth\/confirm\?token=/.test(message.text))
    assert.ok(signInMail, 'native sign-in mail reached the reviewer')
    await signin.goto(signInMail.text.match(/http:\/\/[^\s]+\/auth\/confirm\?token=[^\s]+/)[0])
    await signin.getByRole('button', { name: 'Confirm', exact: true }).click()
    await signin.waitForURL(/\/app$/)
    await signin.close()

    await page.getByRole('button', { name: 'Retry review' }).click()
    await page.getByRole('heading', { name: title }).waitFor()
    await page.getByText(`Revision ${claim.revision}`, { exact: false }).waitFor()
    await page.getByRole('region', { name: 'Submitted expenses' }).getByText(/Sydney Bistro/).waitFor()
    await page.getByRole('region', { name: 'Submitted expenses' }).getByText('Client meal · Meals · Field Sales').waitFor()
    const overLimit = page.getByRole('region', { name: 'Policy exceptions' }).getByRole('listitem').filter({ hasText: 'Over the Meals limit' })
    await overLimit.getByText(explanation, { exact: false }).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false)
    await page.getByRole('radio', { name: 'Return for correction' }).check()
    await page.getByRole('textbox', { name: 'Reason (required if returning or rejecting)' }).fill('Please confirm the headcount')
    await page.getByRole('button', { name: 'Return for correction' }).click()
    await page.getByRole('status').filter({ hasText: 'was recorded' }).waitFor()
    const saved = await api(employee.context, origin, `claims/${claim.id}`)
    assert.deepEqual(saved.decisions.map(d => [d.decision, d.reason, d.revision]), [['returned', 'Please confirm the headcount', claim.revision]])
    assert.deepEqual(saved.events.filter(e => e.action === 'claim-returned').map(e => e.detail.channel), ['email'])
    await employee.page.goto(`${origin}/app#/claims/${claim.id}`)
    await employee.page.getByRole('region', { name: 'History' }).getByText(`email link · revision ${claim.revision}`, { exact: false }).waitFor()
    await page.reload()
    await page.getByRole('alert').filter({ hasText: 'already used' }).waitFor()
    console.log('Email approval browser journey passed at 390 px')
  } finally {
    await browser?.close()
    await server?.close()
  }
}
