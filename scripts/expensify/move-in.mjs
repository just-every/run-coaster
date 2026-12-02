import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

/** The transport is the installation's authenticated, same-origin owner session. */
export async function moveExpensify(post, { policy, reports, policyId, taxCode, receipts = [], apply = false }, progress = () => {}) {
  const source = 'expensify'
  const [policyExport, csv, images] = await Promise.all([
    readFile(policy, 'utf8'), readFile(reports, 'utf8'),
    Promise.all(receipts.map(async path => ({ name: basename(path), base64: (await readFile(path)).toString('base64') }))),
  ])
  const people = { source, policyExport, mapping: { policyId, taxCode, activeRoster: true } }
  const history = { source, filename: basename(reports), csv, receipts: images, mapping: { format: 'integration-server', date: 'YYYY-MM-DD', policyId } }
  const startedAt = performance.now()
  const send = (stage, task) => {
    progress({ stage, elapsedMs: Math.round(performance.now() - startedAt) })
    return task()
  }

  const roster = await send('preview policy', () => post('preview', people))
  const review = await send('preview reports', () => post('preview', history))
  const receipt = {
    policy: roster.summary,
    history: { counts: review.summary.reconciliation, totalMinor: review.summary.totalMinor, diagnostics: review.summary.diagnostics },
    applied: false,
  }
  if (!apply) return receipt
  if (review.summary.errors.length) return receipt

  const appliedRoster = await send('commit policy', () => post('commit', { ...people, fingerprint: roster.fingerprint }))
  receipt.rosterChanged = appliedRoster.changed
  const applied = await send('commit reports', () => post('commit', { ...history, fingerprint: review.fingerprint }))
  let job = applied.job
  while (job.state !== 'completed') {
    const resumed = await send('resume reports', () => post('resume', { source, id: job.id, mappingVersion: job.mappingVersion }))
    if (resumed.job.checkpoint <= job.checkpoint && resumed.job.state !== 'completed') throw new Error(`Import ${job.id} stopped at ${job.checkpoint} of ${job.total}`)
    job = resumed.job
  }
  progress({ stage: 'completed', elapsedMs: Math.round(performance.now() - startedAt) })
  return { ...receipt, applied: true, job: { id: job.id, checkpoint: job.checkpoint, total: job.total } }
}

async function main() {
  const { values } = parseArgs({ options: {
    base: { type: 'string' }, 'browser-state': { type: 'string' }, policy: { type: 'string' }, reports: { type: 'string' },
    'policy-id': { type: 'string' }, 'tax-code': { type: 'string' }, receipt: { type: 'string', multiple: true },
    apply: { type: 'boolean' },
  } })
  const keys = ['base', 'browser-state', 'policy', 'reports', 'policy-id', 'tax-code']
  if (!keys.every(key => values[key])) throw new Error('Required: --base --browser-state --policy --reports --policy-id --tax-code. Optional: --receipt FILE (repeatable), --apply.')
  const url = new URL(values.base)
  if (url.href !== url.origin + '/' || !(url.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new Error('Use the installation origin (HTTPS or loopback)')
  const { request } = await import('@playwright/test')
  const context = await request.newContext({ baseURL: url.origin, storageState: values['browser-state'], timeout: 60_000, maxRedirects: 0 })
  try {
    const result = await moveExpensify(async (op, data) => {
      const response = await context.post(`/api/coaster/import/${op}`, { data, headers: { origin: url.origin } })
      if (!response.ok()) throw new Error(`Import ${op} failed (HTTP ${response.status()}). Check the owner's session and preview again.`)
      return response.json()
    }, { policy: values.policy, reports: values.reports, policyId: values['policy-id'], taxCode: values['tax-code'], receipts: values.receipt, apply: values.apply }, stage => console.error(JSON.stringify(stage)))
    console.log(JSON.stringify(result, null, 2))
    if (values.apply && !result.applied) process.exitCode = 1
  } finally {
    await context.dispose()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
