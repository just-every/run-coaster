import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { api } from '../browser-journey.mjs'

export async function nexoniaJourney(owner, origin, width) {
  const { page, context } = owner
  const { business } = await api(context, origin, 'state')
  await page.setViewportSize({ width, height: 1000 })
  await page.goto(origin + '/app#/move-in')
  const section = page.getByRole('region', { name: 'Emburse history', exact: true })
  await section.getByLabel('Emburse product').selectOption('nexonia')
  await expect(section.getByLabel('Dates in the Emburse export')).toHaveValue('MM/DD/YYYY')
  const csv = (await readFile('tests/fixtures/nexonia-expenses.csv', 'utf8')).replaceAll(',USD,', ',' + business.currency + ',')
  const buffer = Buffer.from('\ufeff' + csv.replaceAll('\n', '\r\n'))
  const filename = `nexonia-expenses-${width}.csv`
  await section.getByLabel('Emburse export CSV').setInputFiles({ name: filename, mimeType: 'text/csv', buffer })
  await section.getByRole('button', { name: 'Preview Emburse export' }).click()
  await expect(section.getByText(/repeated Nexonia expense 784004/)).toBeVisible()
  assert.ok(!(await api(context, origin, 'import')).history.some(row => row.source === 'nexonia'))
  await section.getByRole('button', { name: 'Import 13 expenses', exact: true }).click()
  await expect(section.getByText(/Café Tōrō, LLC/)).toBeVisible()
  await expect(section.getByText('Denver, February · Approved · Paid by Company · Meals · GL 6300')).toBeVisible()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  const jobs = page.getByRole('region', { name: 'Imports', exact: true })
  const job = jobs.getByRole('listitem').filter({ hasText: 'Nexonia · Imported' })
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    job.getByRole('button', { name: 'Download original CSV' }).click(),
  ])
  assert.equal(download.suggestedFilename(), filename)
  assert.deepEqual(await readFile(await download.path()), buffer)
  await job.getByRole('button', { name: 'Undo import' }).click()
  await expect(section.getByText(/Café Tōrō, LLC/)).toHaveCount(0)
}
