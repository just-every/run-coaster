import assert from 'node:assert/strict'
import { test } from 'node:test'
import { harness } from './harness.mjs'

for (const currency of ['JPY', 'KWD', 'ZZZ']) {
  test(`Company setup refuses ${currency} without creating any expense settings`, async () => {
    const h = await harness()
    try {
      const result = await h.send('/__test/company-setup', {
        name: 'Cedarline Survey & Field', timeZone: 'UTC', currency, expenseCategories: [{ name: 'Travel' }],
      })
      assert.equal(result.status, 400)
      const state = await h.get('state')
      assert.equal(state.business, null)
      assert.deepEqual(state.categories, [])
    } finally {
      await h.close()
    }
  })
}
