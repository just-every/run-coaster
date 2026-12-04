import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { records, rows } from '../browser-archive.mjs'
import { api, PEOPLE } from '../browser-journey.mjs'
import { command, fresh, freePort, signIn, start, startCli } from '../browser-runtime.mjs'
import { receipt } from '../harness.mjs'

export async function companySetupJourney() {
  const root = await fresh(), ownerEmail = 'owner@harbourfinch.example'
  let server, browser, destination
  const company = {
    name: 'Cedarline Survey & Field',
    currency: 'CAD',
    locale: 'en-CA',
    timeZone: 'America/Toronto',
    website: 'https://cedarline.example',
    expenseCategories: [{ name: 'Survey supplies' }, { name: 'Lodging', accountCode: '6100', taxCode: 'HST' }],
    people: [
      { name: 'Private Survey Manager', email: PEOPLE.manager, role: 'manager' },
      { name: 'Private Field Employee', email: PEOPLE.employee, role: 'employee', approver: PEOPLE.manager },
    ],
  }
  async function setup(port, details) {
    await mkdir(join(root, '.seed'), { recursive: true })
    const answers = join(root, '.seed', 'company-answers.json')
    await writeFile(answers, JSON.stringify({ OWNER_EMAIL: ownerEmail, company: details }), { mode: 0o600 })
    try { await command(root, ['setup', '--answers', answers, '--port', String(port), '--non-interactive']) }
    finally { await rm(answers, { force: true }) }
  }
  try {
    const port = await freePort()
    await setup(port, company)
    const settings = await readFile(join(root, '.dev.vars'))
    const branding = JSON.parse(await readFile(join(root, 'src/branding.json'), 'utf8'))
    assert.deepEqual([branding.name, branding.currency, branding.locale, branding.timeZone, branding.contact?.website],
      [company.name, company.currency, company.locale, company.timeZone, company.website])
    server = await startCli(root, port)
    for (const path of [
      '/src/first-run.json', '/src/first-run.json?raw', '/src/first-run.json?import',
      '/@id/virtual:coaster-company-setup', '/@id/__x00__virtual:coaster-company-setup',
    ]) {
      const response = await fetch(server.origin + path)
      assert.ok([403, 404].includes(response.status), path)
      assert.ok(!(await response.text()).includes(company.people[0].name), path)
    }
    await server.close()
    server = undefined
    await command(root, ['build'])
    const client = join(root, 'dist/client')
    for (const file of (await readdir(client, { recursive: true })).filter(file => file.endsWith('.js'))) {
      assert.ok(!(await readFile(join(client, file), 'utf8')).includes(company.people[0].name), file)
    }
    server = await start(root, port)
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
    const owner = await browser.newContext()
    const employee = await browser.newContext()
    const home = await fetch(server.origin)
    assert.equal(home.status, 200)
    assert.ok((await home.text()).includes(company.name.replace('&', '&amp;')))
    assert.equal((await fetch(server.origin + '/api/coaster/state')).status, 401)
    await signIn(owner, server.origin, ownerEmail)
    const ownerPage = await owner.newPage()
    await ownerPage.goto(server.origin + '/app')
    assert.equal(new URL(ownerPage.url()).pathname, '/app')
    await ownerPage.getByRole('button', { name: 'New claim', exact: true }).waitFor()
    const state = await api(owner, server.origin, 'state')
    assert.deepEqual([state.business.name, state.business.currency, state.business.timezone], [company.name, company.currency, company.timeZone])
    assert.deepEqual(state.business.mileage_rates, [])
    assert.equal(state.business.receipt_threshold_minor, 0, 'a non-USD workspace starts with receipts expected at every amount')
    assert.equal(state.members.find(person => person.email === PEOPLE.employee).approver_email, PEOPLE.manager)
    await api(owner, server.origin, 'settings/members/invite', { email: PEOPLE.employee })
    await signIn(employee, server.origin, PEOPLE.employee, { invitation: true })
    const page = await employee.newPage()
    await page.goto(server.origin + '/app')
    await page.getByRole('button', { name: 'New claim', exact: true }).waitFor()
    assert.equal((await employee.request.post(server.origin + '/api/coaster/settings/members/invite', {
      headers: { origin: server.origin }, data: { email: PEOPLE.manager },
    })).status(), 403)

    const category = state.categories.find(category => category.name === 'Survey supplies')
    const claim = await api(employee, server.origin, 'claims', { title: 'First field visit' })
    const attached = await api(employee, server.origin, `claims/${claim.id}/receipts`, { version: claim.version, ...await receipt('hotel') })
    const draft = await api(employee, server.origin, `claims/${claim.id}/items`, {
      version: attached.claim.version, kind: 'receipt', date: '2026-10-19', merchant: 'Field Supplies', amount: '32.01',
      receipt: attached.receipt, allocations: [{ category: category.id }],
    })
    const submission = await employee.request.post(server.origin + `/api/coaster/claims/${claim.id}/submit`, {
      headers: { origin: server.origin }, data: { version: draft.version },
    })
    assert.equal(submission.status(), 409, 'submission cannot freeze blank accounting codes')
    assert.equal((await api(employee, server.origin, `claims/${claim.id}`)).claim.status, 'draft')
    await api(owner, server.origin, 'settings/categories', { id: category.id, name: category.name, accountCode: '6400', taxCode: 'HST' })
    const submitted = await api(employee, server.origin, `claims/${claim.id}/submit`, { version: draft.version })
    assert.deepEqual([submitted.status, submitted.approver_email, submitted.total_minor], ['submitted', PEOPLE.manager, 3201])
    await owner.close()
    await employee.close()
    await browser.close()
    browser = undefined
    await server.close()
    server = undefined

    await setup(port, { ...company, name: 'Cedarline Updated', currency: 'USD' })
    assert.ok(settings.equals(await readFile(join(root, '.dev.vars'))), 'setup preserves the private settings byte for byte')
    await command(root, ['export', '--output', 'exports/company.rer'])
    const archive = join(root, 'exports', 'company.rer')
    const exported = await records(archive)
    const data = rows(exported)
    const byTable = table => data.filter(entry => entry.table === table).map(entry => entry.row)
    assert.equal(byTable('c_events').filter(row => row.action === 'company-expenses-initialized').length, 1)
    const [business] = byTable('c_business')
    assert.deepEqual([business.name, business.currency], [company.name, company.currency])
    const revision = byTable('c_revisions').find(row => row.claim_id === claim.id)
    const [allocation] = JSON.parse(revision.snapshot).items[0].allocations
    assert.deepEqual([revision.total_minor, allocation.account_code, allocation.tax_code], [3201, '6400', 'HST'])
    assert.ok(!exported[0].tables.some(table => table.name === 'rer_first_run'))

    destination = await fresh()
    const destPort = await freePort()
    await command(destination, ['setup', '--owner-email', ownerEmail, '--port', String(destPort)])
    await command(destination, ['import', '--input', archive, '--yes'])
    await command(destination, ['export', '--output', 'exports/restored.rer'])
    assert.deepEqual(rows(await records(join(destination, 'exports', 'restored.rer'))), data)
    console.log('PASS company setup, private roster, claim submission and archive round trip')
  } finally {
    await browser?.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
    if (destination) await rm(destination, { recursive: true, force: true })
  }
}
