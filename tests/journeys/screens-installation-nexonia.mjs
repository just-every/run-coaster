import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { api } from '../browser-journey.mjs'

export async function nexoniaJourney(owner, origin) {
  const { page, context } = owner
  const { business } = await api(context, origin, 'state')
  await page.goto(origin + '/app#/move-in')
  const section = page.getByRole('region', { name: 'Emburse history', exact: true })
  await section.getByLabel('Emburse product').selectOption('nexonia')
  await expect(section.getByLabel('Dates in the Emburse export')).toHaveValue('MM/DD/YYYY')
  const csv = (await readFile('tests/fixtures/nexonia-expenses.csv', 'utf8')).replaceAll(',USD,', ',' + business.currency + ',')
  await section.getByLabel('Emburse export CSV').setInputFiles({
    name: 'nexonia-expenses.csv', mimeType: 'text/csv', buffer: Buffer.from(csv),
  })
  await section.getByRole('button', { name: 'Preview Emburse export' }).click()
  await expect(section.getByText(/repeated Nexonia expense 784004/)).toBeVisible()
  assert.ok(!(await api(context, origin, 'import')).history.some(row => row.source === 'nexonia'))
  await section.getByRole('button', { name: 'Import 13 expenses', exact: true }).click()
  await expect(section.getByText(/Café Tōrō, LLC/)).toBeVisible()
  const jobs = page.getByRole('region', { name: 'Imports', exact: true })
  await jobs.getByRole('listitem').filter({ hasText: 'Nexonia' }).getByRole('button', { name: 'Undo import' }).click()
  await expect(section.getByText(/Café Tōrō, LLC/)).toHaveCount(0)
}
