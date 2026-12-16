// Exercise the same keyboard path before working with a claim form.
import { expect } from '@playwright/test'

export async function openClaimAction(page, name) {
  const section = page.getByRole('region', { name, exact: true })
  const toggle = section.getByRole('button', { name, exact: true })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  const fields = section.locator(`[id="${await toggle.getAttribute('aria-controls')}"]`)
  await expect(fields).toBeHidden()
  await toggle.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(fields).toBeVisible()
  return section
}
