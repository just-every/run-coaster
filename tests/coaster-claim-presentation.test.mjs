import test from 'node:test'
import assert from 'node:assert/strict'
import { claimExpenses, expenseCounts, expenseSource } from '../src/coaster/claim-presentation.ts'

test('CLAIM-006 a returned supply receipt keeps its earlier split and counts once in the corrected draft and review', () => {
  const part = (description, cost_centre, amount_minor) => ({
    description, cost_centre, amount_minor, category_id: 'supplies', category_name: 'Office supplies',
  })
  const receipt = { id: 'original', name: 'officeworks.png' }
  const original = {
    id: 'supplies', project: 'Orbit', amount_minor: 4000, receipt,
    allocations: [part('Backdrop', 'Orbit', 2500), part('Floor plan', 'Orchid', 1500)],
  }
  const corrected = {
    id: original.id, project: 'Orchid', amount_minor: 4000, receipt_id: receipt.id,
    allocations: [part('Backdrop', 'Orbit', 1200), part('Floor plan', 'Orchid', 1000), part('Proof sheets', 'Orbit', 1800)],
  }
  const returned = { revision: 1, snapshot: { items: [original] } }
  const draft = { claim: { status: 'returned', revision: 1 }, items: [corrected], revisions: [returned] }
  const review = {
    claim: { status: 'submitted', revision: 2 },
    items: [{ ...corrected, allocations: corrected.allocations.map(p => ({ ...p, category_name: 'Renamed later' })) }],
    revisions: [returned, { revision: 2, snapshot: { items: [{ ...corrected, receipt }] } }],
  }
  assert.equal(expenseSource(draft.claim.status, draft.claim.revision), 'Saved draft after revision 1')
  assert.equal(expenseSource(review.claim.status, review.claim.revision), 'Revision 2')

  for (const detail of [draft, review]) {
    const saved = structuredClone(detail)
    for (let open = 0; open < 2; open++) {
      const { expenses, counts, rows } = claimExpenses(detail)
      assert.equal(counts, '1 expense · 3 parts · 1 receipt')
      assert.equal(expenses.length, 1)
      assert.equal(expenses[0].project, 'Orchid')
      assert.deepEqual(expenses[0].allocations, corrected.allocations)
      assert.equal(expenses[0].allocations.reduce((n, p) => n + p.amount_minor, 0), 4000)
      assert.match(rows[0].note, /revision 1.*Orbit.*different breakdown/i)
      assert.equal(expenseCounts(detail.revisions[0].snapshot.items), '1 expense · 2 parts · 1 receipt')
      assert.deepEqual(detail.revisions[0].snapshot.items[0].allocations.map(p => p.amount_minor), [2500, 1500])
    }
    assert.deepEqual(detail, saved)
  }
})
