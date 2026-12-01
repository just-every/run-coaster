// Real CLI revision history and event cursor recovery across both archive schemas.
import assert from 'node:assert/strict'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { agency, harness } from './harness.mjs'
import { records, rows } from './browser-archive.mjs'
import { command, fresh } from './browser-runtime.mjs'

const roots = []
const installation = async () => {
  const root = await fresh()
  roots.push(root)
  return root
}
const archivePath = 'exports/approvals.rer'
const exportRows = async root => {
  await command(root, ['export', '--output', archivePath])
  return rows(await records(join(root, archivePath)))
}
const restore = async source => {
  const destination = await installation()
  await mkdir(join(destination, 'exports'))
  await copyFile(join(source, archivePath), join(destination, 'exports/source.rer'))
  await command(destination, ['import', '--input', 'exports/source.rer', '--yes'])
  return { destination, restored: await exportRows(destination) }
}
const journal = archive => archive.filter(row => row.table === 'agent_door_events').map(({ row }) => row)
let h
try {
  const source = await installation()
  const migrationDirectory = join(source, 'migrations/core')
  await rm(join(migrationDirectory, '0094_claim_approval_events.sql'))
  h = await harness({ migrationDirectory, persistencePath: join(source, '.wrangler/state/v3'), databaseId: 'local-foundation-only' })
  const t = await agency(h)
  let claim = await h.post('claims', { title: 'Archived approval' }, t.sam)
  const path = `claims/${claim.id}`
  claim = await h.post(path + '/items', {
    version: claim.version, kind: 'mileage', date: '2026-05-10', merchant: 'Archived mileage', distance: '2', allocations: [{ category: t.c.car }],
  }, t.sam)
  claim = await h.post(path + '/submit', { version: claim.version }, t.sam)
  await h.post(path + '/decision', { version: claim.version, revision: claim.revision, decision: 'approved' }, t.priya)
  const history = (await h.db.prepare('SELECT id, at FROM c_events WHERE claim_id=? AND action IN (?,?) ORDER BY seq').bind(claim.id, 'claim-submitted', 'claim-approved').all()).results
  await h.close()
  h = undefined
  const old = await exportRows(source)
  assert.deepEqual(journal(old), [])

  const { destination, restored } = await restore(source)
  assert.deepEqual(restored.filter(row => row.table !== 'agent_door_events'), old, 'earlier portable records round-trip exactly')
  const events = journal(restored).sort((a, b) => a.sequence - b.sequence).map(row => JSON.parse(row.event))
  const uri = `coaster://claims/${claim.id}`
  assert.deepEqual(events.map(event => [event.id, event.at, event.uri, event.type, event.actor.person.name]), [
    [history[0].id, history[0].at, uri, 'approval.pending', 'sam'],
    [history[1].id, history[1].at, uri, 'approval.decided', 'priya'],
  ])
  assert.deepEqual((await restore(destination)).restored, restored, 'current archives preserve every event and cursor without duplicates')
  console.log('Claim approval archives preserve portable rows, event IDs, ordering and attribution')
} finally {
  await h?.close()
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })))
}
