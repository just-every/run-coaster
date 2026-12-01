import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'

export async function sageJourney(owner, origin, currency) {
  const { page } = owner
  const fixture = await readFile(new URL('../fixtures/sage-business-expenses.csv', import.meta.url), 'utf8')
  const [header, row] = fixture.split('\n')
  const csv = Buffer.from(`\uFEFF${header},Project\r\n${row.replace(',USD,', `,${currency},`)},Client travel\r\n`)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto(`${origin}/app#/move-in`)
  await page.reload()
  const sage = page.getByRole('region', { name: 'Sage expense history' })
  const file = sage.getByLabel('Sage expenses CSV')
  const preview = sage.getByRole('button', { name: 'Preview Sage export' })
  const commit = sage.getByRole('button', { name: 'Import 1 expense', exact: true })
  const upload = buffer => file.setInputFiles({ name: 'sage.csv', mimeType: 'text/csv', buffer })

  await upload(Buffer.from(csv.toString().replace('11/02/2026', '02/30/2026')))
  await preview.click()
  await expect(sage.getByText(/Row 2.*is not a MM\/DD\/YYYY date/)).toBeVisible()
  await expect(commit).toBeDisabled()
  await upload(csv)
  await preview.click()
  await expect(sage.getByText(/Columns kept.*Project/)).toBeVisible()
  await commit.click()
  await expect(sage.getByRole('cell', { name: /Café.*Meals.*PAID/ })).toBeVisible()

  await page.setViewportSize({ width: 390, height: 1000 })
  await preview.click()
  await expect(sage.getByText('1 expense already in Sage history.')).toBeVisible()
  await commit.click()
  await expect(sage.getByText('These expenses are already in Sage history.')).toBeVisible()
  await expect(sage.getByRole('row')).toHaveCount(2)
  const imports = page.getByRole('region', { name: 'Imports', exact: true })
  const job = imports.getByRole('listitem').filter({ hasText: 'Sage Expense Management' })
  await expect(job).toHaveCount(1)
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    job.getByRole('button', { name: 'Download original CSV' }).click(),
  ])
  assert.equal(download.suggestedFilename(), 'sage.csv')
  assert.deepEqual(await readFile(await download.path()), csv)
  await job.getByRole('button', { name: 'Undo import' }).click()
  await expect(sage.getByText('No Sage expense history imported')).toBeVisible()
  await expect(job).toContainText('Undone')
}
