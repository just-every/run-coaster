import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { harness, receipt } from './harness.mjs'

test('Juniper Legal applies its native receipt rule and carries disbursements through claims and accounting', async () => {
  const example = JSON.parse(await readFile(new URL('../examples/juniper-legal/settings.json', import.meta.url)))
  const h = await harness()
  try {
    const { business, categories } = example
    await h.post('settings/business', business)
    const category = await h.post('settings/categories', categories.disbursements)
    const office = await h.post('settings/categories', categories.office)
    const approver = 'lead@juniper-legal.test'
    const lead = await h.person(approver, { manager: true })
    const clerk = await h.person('clerk@juniper-legal.test', { employee: true }, approver)
    const finance = await h.person('finance@juniper-legal.test', { finance: true })
    const draft = await h.post('claims', { title: 'JL-1042 tribunal filing' }, clerk)
    const route = `claims/${draft.id}`
    const purchase = { kind: 'receipt', date: '2026-10-20', merchant: 'Tribunal filing office' }
    const disbursement = await h.post(`${route}/items`, {
      ...purchase, version: draft.version, amount: '35.00', allocations: [{ category: category.id }],
    }, clerk)
    const split = await h.post(`${route}/items`, {
      ...purchase, version: disbursement.version, merchant: 'Office supply shop', amount: '25.00',
      allocations: [{ category: office.id, amount: '15.00' }, { category: category.id, amount: '10.00' }],
    }, clerk)
    const workspace = await h.get('state', clerk)
    assert.deepEqual([workspace.business.currency, workspace.business.timezone, workspace.business.receipt_threshold_minor], ['CAD', 'America/Toronto', 2500])
    const expectedNames = [categories.disbursements.name, categories.office.name]
    assert.deepEqual(workspace.claims.find(claim => claim.id === draft.id).category_names, expectedNames)
    assert.ok(!(await h.get('state', finance)).claims.some(claim => claim.id === draft.id), 'private draft category remains private')
    const detail = await h.get(route, clerk)
    assert.equal(detail.exceptions.length, 1, 'the purchase at exactly CAD 25.00 does not need a receipt')
    assert.match(detail.exceptions[0].message, /No receipt for an expense over CAD 25\.00/)
    await h.post(`${route}/submit`, { version: split.version }, clerk, 409)
    const attachment = await h.post(`${route}/receipts`, { version: split.version, item: detail.items[0].id, ...await receipt('uber') }, clerk)
    const submitted = await h.post(`${route}/submit`, { version: attachment.claim.version }, clerk)
    await h.post('settings/categories', { ...categories.disbursements, id: category.id, name: 'Tribunal Costs' })
    assert.deepEqual((await h.get('state', lead)).claims.find(claim => claim.id === draft.id).category_names, expectedNames)
    await h.post(`${route}/decision`, { version: submitted.version, revision: submitted.revision, decision: 'approved' }, lead)
    const batch = await h.post('batches', { claims: [draft.id] }, finance)
    await h.post(`batches/${batch.id}/approve`, { version: batch.version, expectedTotal: 6000 }, finance)
    const file = await h.send(`/api/coaster/batches/${batch.id}/accounting.csv`, undefined, finance)
    assert.equal(file.status, 200)
    assert.ok(file.text.includes('"Hearing and Mediation Disbursements","6240","DISB","","35.00","CAD"'))
    assert.ok(file.text.includes('"Office Supplies","6500","HST","","15.00","CAD"'))
    assert.ok(!file.text.includes('"Tribunal Costs"'), 'reviewed export keeps the submitted category name')
  } finally {
    await h.close()
  }
})
