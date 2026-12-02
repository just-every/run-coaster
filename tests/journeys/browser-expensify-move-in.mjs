import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import { parseCsv } from '../../src/coaster/imports/csv-parser.mjs'
import { moveExpensify } from '../../scripts/expensify/move-in.mjs'
import { api } from '../browser-journey.mjs'
import { command, freePort, fresh, signIn, start } from '../browser-runtime.mjs'

const folder = 'tests/fixtures/expensify-aster'
const paths = {
  policy: folder + '/source-policy.json', reports: folder + '/reports.csv',
  policyId: 'A57E000000000014', taxCode: 'NONE',
  receipts: ['bistro.png', 'hotel.png', 'uber.png'].map(name => 'tests/fixtures/receipts/' + name),
}
const money = (value, currency) => currency === 'USD'
  ? (Number(value) < 0 ? '−$' : '$') + Math.abs(Number(value)).toFixed(2)
  : currency + ' ' + Number(value).toFixed(2)

async function checkSample(region, row, hasReceipt) {
  const details = region.locator('details').filter({ has: region.page().getByText(row.reportName, { exact: true }) })
  await details.locator('summary').click()
  const summary = await details.locator('summary').textContent()
  for (const value of [row.reportName, row.accountEmail, row.displayStatus, money(row.reportTotal, row.currency)]) assert.ok(summary.includes(value))
  const heading = await details.locator(':scope > p').textContent()
  for (const value of [row.reportID, row.managerEmail, row.submitted, row.approved, row.reimbursed].filter(Boolean)) assert.ok(heading.includes(value))
  const expense = details.locator('li').filter({ hasText: row.transactionID })
  const text = await expense.textContent()
  for (const value of [row.merchant, row.created, money(row.amount, row.currency), row.category, row.categoryGlCode, row.tag, row.comment, row.inserted]) {
    assert.ok(text.includes(value), 'An imported expense field changed in the browser')
  }
  assert.ok(text.includes(row.reimbursable === 'true' ? 'Reimbursable' : 'Non-reimbursable'))
  assert.equal(text.includes(' · Billable'), row.billable === 'true')
  if (row.originalCurrency !== row.currency) assert.ok(text.includes(money(row.originalAmount, row.originalCurrency)) && text.includes(row.currencyConversionRate))
  if (hasReceipt) {
    const link = expense.getByRole('link', { name: row.receiptFilename + ' · receipt retained', exact: true })
    const response = await region.page().request.get(new URL(await link.getAttribute('href'), region.page().url()).href)
    assert.equal(response.status(), 200)
    assert.deepEqual(await response.body(), await readFile('tests/fixtures/receipts/' + row.receiptFilename))
  } else if (row.receiptID) await expense.getByText(/Receipt file unavailable/).waitFor()
  await details.locator('summary').click()
}

/** The same file mover and browser proof run on a fresh build and the local rehearsal installation. */
export async function browserExpensifyMoveIn({ browser, origin, owner, loginEmployee, preApply = async () => {}, checkNoMail = () => {} }) {
  const source = parseCsv(await readFile(paths.reports, 'utf8'))
  const post = (op, input) => api(owner, origin, `import/${op}`, input)
  const dryAt = performance.now(), dry = await moveExpensify(post, paths), dryMs = Math.round(performance.now() - dryAt)
  assert.equal(dry.history.counts.reports.input, 48)
  assert.equal(dry.policy.counts.members.input, 72)
  assert.deepEqual((await api(owner, origin, 'import')).history, [])
  await preApply()
  const stages = [], applied = await moveExpensify(post, { ...paths, apply: true }, stage => stages.push(stage))
  assert.ok(applied.applied)
  const native = await api(owner, origin, 'state')
  assert.equal(native.members.filter(member => member.active === 1).length, 72)
  const destination = await api(owner, origin, 'import')
  assert.deepEqual([destination.history.filter(r => r.kind === 'report').length, destination.history.filter(r => r.kind === 'expense').length], [48, 240])
  const auditBefore = await api(owner, origin, 'history')
  const replayAt = performance.now(), replay = await moveExpensify(post, { ...paths, apply: true }), replayMs = Math.round(performance.now() - replayAt)
  assert.deepEqual(replay.job, applied.job)
  assert.equal(replay.rosterChanged, false)
  assert.deepEqual(await api(owner, origin, 'import'), destination)
  assert.deepEqual(await api(owner, origin, 'history'), auditBefore)
  await checkNoMail()

  const samples = [0, 1, 5, 14, 21].map(index => source.rows[index])
  for (const width of [1440, 390]) {
    const page = await owner.newPage()
    await page.setViewportSize({ width, height: 1000 })
    await page.goto(origin + '/app#/settings')
    const team = page.getByRole('heading', { name: 'People', exact: true }).locator('xpath=ancestor::section')
    await team.waitFor()
    const person = team.locator('tbody tr').filter({ has: page.locator('td:nth-child(2)').getByText('marta.kovac@example.com', { exact: true }) })
    assert.match(await person.textContent(), /Employee, Manager, Admin/)
    assert.doesNotMatch(await person.textContent(), /inactive/)
    await page.goto(origin + '/app#/move-in')
    await page.getByRole('button', { name: 'View report and expense details' }).click()
    const region = page.getByRole('region', { name: 'Expensify report details' })
    await region.getByText('48 reports', { exact: true }).waitFor()
    for (const row of samples) await checkSample(region, row, paths.receipts.some(file => file.endsWith('/' + row.receiptFilename)))
    await region.getByText('Archived – courier account', { exact: true }).waitFor()
    await page.close()

    for (const email of new Set(samples.map(row => row.accountEmail))) {
      const context = await browser.newContext({ viewport: { width, height: 1000 } })
      try {
        await loginEmployee(context, email)
        const employee = await context.newPage()
        await employee.goto(origin + '/app')
        await employee.getByRole('button', { name: 'View imported expense history' }).click()
        const own = employee.getByRole('region', { name: 'Imported history', exact: true })
        await own.waitFor()
        for (const row of samples.filter(row => row.accountEmail === email)) await checkSample(own, row, paths.receipts.some(file => file.endsWith('/' + row.receiptFilename)))
        assert.equal(await own.getByText('Archived – courier account', { exact: true }).count(), 0)
        assert.equal(await employee.getByRole('link', { name: 'Move in', exact: true }).count(), 0)
      } finally { await context.close() }
    }
  }
  return { policy: applied.policy.counts, history: applied.history.counts, diagnostics: applied.history.diagnostics,
    job: applied.job, samples: samples.map(row => row.transactionID), dryMs, stages, replayMs }
}

export async function runExpensifyMoveInJourney() {
  const root = await fresh(), port = await freePort()
  const browser = await chromium.launch({ headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] })
  let server
  try {
    await command(root, ['setup', '--owner-email', 'owner@example.com', '--port', String(port)])
    server = await start(root, port)
    const owner = await browser.newContext()
    await signIn(owner, server.origin, 'owner@example.com')
    const page = await owner.newPage()
    await page.goto(server.origin + '/app')
    if (page.url().endsWith('/setup')) {
      await page.getByRole('checkbox').check()
      await page.getByRole('button', { name: 'Finish setup' }).click()
      await page.waitForURL(/\/app/)
    }
    await api(owner, server.origin, 'settings/business', { name: 'Aster Fieldworks', currency: 'USD', timezone: 'America/Toronto' })
    const baselineMessages = server.messages.length
    const result = await browserExpensifyMoveIn({
      browser, origin: server.origin, owner,
      loginEmployee: (context, email) => signIn(context, server.origin, email),
      checkNoMail: () => assert.equal(server.messages.length, baselineMessages),
    })
    console.log(JSON.stringify(result))
  } finally {
    await browser.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
}
