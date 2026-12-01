import assert from 'node:assert/strict'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { records, rows, tampered } from '../browser-archive.mjs'
import { api, PEOPLE, session, setUp } from '../browser-journey.mjs'
import { command, freePort, fresh, start } from '../browser-runtime.mjs'

export async function runLegalEntitiesJourney() {
  const ownerEmail = 'owner@harbourfinch.example'
  const setup = (root, port) => command(root, ['setup', '--owner-email', ownerEmail, '--port', String(port)])
  const navigate = (page, name) => page.getByRole('navigation', { name: 'Coaster' }).getByRole('link', { name, exact: true }).click()
  const roots = []
  let browser, server
  try {
    const source = await fresh(), port = await freePort()
    roots.push(source)
    await setup(source, port)
    server = await start(source, port)
    const { origin } = server
    const executablePath = process.env.CHROMIUM_PATH || process.env.COASTER_CHROMIUM
    browser = await chromium.launch({ headless: true, executablePath, args: ['--no-sandbox'] })
    const owner = await session(browser, source, origin, 'owner', 1440)
    await setUp(owner, origin)
    await owner.page.reload()
    await navigate(owner.page, 'Settings')
    const entities = owner.page.locator('section').filter({ has: owner.page.getByRole('heading', { name: 'Legal entities', exact: true }) })
    const names = ['Harbour Services', 'Finch Operations']
    for (const name of names) {
      await entities.getByLabel('Legal entity name', { exact: true }).fill(name)
      await entities.getByRole('button', { name: 'Add legal entity', exact: true }).click()
      await entities.getByRole('heading', { name, exact: true }).waitFor()
      await entities.getByLabel('Legal entity', { exact: true }).selectOption({ label: name })
      await entities.getByLabel('Employee', { exact: true }).selectOption(PEOPLE.employee)
      await entities.getByRole('button', { name: 'Assign employee', exact: true }).click()
      await entities.getByRole('button', { name: `Remove Sam Taylor from ${name}`, exact: true }).waitFor()
    }
    const employee = await session(browser, source, origin, 'employee', 390)
    const manager = await session(browser, source, origin, 'manager', 1440)
    const state = await api(employee.context, origin, 'state')
    const category = state.categories.find(c => c.name === 'Car').id
    const claims = []
    for (const [index, name] of names.entries()) {
      await navigate(employee.page, 'Claims')
      await employee.page.getByRole('button', { name: 'New claim', exact: true }).click()
      const title = `${name} visit`
      await employee.page.getByLabel('Claim title', { exact: true }).fill(title)
      await employee.page.getByLabel('Legal entity', { exact: true }).selectOption({ label: name })
      await employee.page.getByRole('button', { name: 'Start claim', exact: true }).click()
      await employee.page.getByRole('heading', { name: title, exact: true }).waitFor()
      await employee.page.getByText(`Legal entity: ${name}`, { exact: true }).waitFor()
      const draft = (await api(employee.context, origin, 'state')).claims.find(c => c.title === title)
      const withItem = await api(employee.context, origin, `claims/${draft.id}/items`, {
        version: draft.version, kind: 'mileage', date: '2026-06-10', merchant: title,
        distance: String(10 + index), allocations: [{ category }],
      })
      const filed = await api(employee.context, origin, `claims/${draft.id}/submit`, { version: withItem.version })
      claims.push(await api(manager.context, origin, `claims/${draft.id}/decision`, { version: filed.version, revision: filed.revision, decision: 'approved' }))
    }

    const finance = await session(browser, source, origin, 'finance', 1440)
    await navigate(finance.page, 'Settings')
    const spend = finance.page.locator('section').filter({ has: finance.page.getByRole('heading', { name: 'Spend', exact: true }) })
    await spend.getByLabel('Group by', { exact: true }).selectOption('entity')
    await spend.getByLabel('Spent from', { exact: true }).fill('2026-06-01')
    await spend.getByLabel('Spent until', { exact: true }).fill('2026-06-30')
    await spend.getByRole('button', { name: 'Show spend', exact: true }).click()
    for (const [i, name] of names.entries()) {
      const group = spend.getByRole('row').filter({ has: finance.page.getByRole('button', { name, exact: true }) })
      await group.getByText(i === 0 ? 'AUD 8.80' : 'AUD 9.68', { exact: true }).first().waitFor()
    }
    await spend.getByRole('button', { name: names[0], exact: true }).click()
    await spend.getByRole('cell', { name: claims[0].title, exact: true }).waitFor()
    await navigate(finance.page, 'Batches')
    await finance.page.getByLabel('Legal entity', { exact: true }).selectOption({ label: names[0] })
    const approved = finance.page.getByRole('table', { name: 'Approved claims' })
    assert.equal(await approved.getByRole('checkbox', { name: new RegExp(claims[1].title) }).count(), 0)
    await approved.getByRole('checkbox', { name: new RegExp(claims[0].title) }).check()
    await finance.page.getByRole('button', { name: /Create batch/ }).click()
    await finance.page.getByRole('heading', { name: /RB-0001/ }).waitFor()
    const batches = (await api(finance.context, origin, 'state')).batches
    assert.deepEqual(batches.map(b => [b.entity_id, b.total_minor]), [[claims[0].entity_id, 880]])
    await browser.close(); browser = undefined
    await server.close(); server = undefined

    const archive = join(source, 'exports/source.rer')
    await command(source, ['export', '--output', 'exports/source.rer'])
    const before = rows(await records(archive))
    assert.equal(before.filter(r => r.table === 'c_legal_entities').length, 2)
    assert.equal(before.filter(r => r.table === 'c_legal_entity_members').length, 2)
    const destination = await fresh()
    roots.push(destination)
    await setup(destination, await freePort())
    await mkdir(join(destination, 'exports'), { recursive: true })
    await command(destination, ['export', '--output', 'exports/empty.rer'])
    const empty = rows(await records(join(destination, 'exports/empty.rer')))
    for (const [code, table, change] of [
      ['revision_entity', 'c_revisions', row => { row.snapshot = JSON.stringify({ ...JSON.parse(row.snapshot), entityId: null }) }],
      ['batch_entity', 'c_batches', row => { row.entity_id = claims[1].entity_id }],
    ]) {
      await writeFile(join(destination, `exports/${code}.rer`), await tampered(archive, table, change), { mode: 0o600 })
      assert.match(await command(destination, ['import', '--input', `exports/${code}.rer`, '--yes'], { expected: 4 }), new RegExp(`coaster_${code}`))
    }
    await command(destination, ['export', '--output', 'exports/after-refusals.rer'])
    assert.deepEqual(rows(await records(join(destination, 'exports/after-refusals.rer'))), empty)
    await copyFile(archive, join(destination, 'exports/source.rer'))
    await command(destination, ['import', '--input', 'exports/source.rer', '--yes'])
    await command(destination, ['export', '--output', 'exports/restored.rer'])
    assert.deepEqual(rows(await records(join(destination, 'exports/restored.rer'))), before)
    console.log('ADMIN-004 browser filing, spend, batching and exact CLI archive restore passed')
  } finally {
    await browser?.close()
    await server?.close()
    await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })))
  }
}
