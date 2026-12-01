import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inventorySchemaIdentity, policy } from '@runeditrun/rer/modules/portability/catalogue'
import { ArchiveVerifier, ContentVerifier, makePart } from '@runeditrun/rer/modules/portability/format'

test('Backup comparison detects changed row IDs and erasure checkpoints in valid archives', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coaster-compare-'))
  try {
    const product = 'just-every/coaster'
    const table = { name: 'expenses', sql: 'CREATE TABLE expenses (venue TEXT)' }
    const schema = await inventorySchemaIdentity({
      objects: [{ ...table, type: 'table' }], kinds: [],
    }, policy({ product }), {})
    const original = join(root, 'original.rer')
    const restored = join(root, 'restored.rer')
    const checkpoint = { sourceIdentity: 'harbour-and-vine', epoch: 1, journal: ['a'.repeat(64)] }
    async function archive(path, { rowid = 6, venue = 'Carlton', exportedAt = '2026-11-30T00:00:00Z', ...overrides } = {}) {
      const manifest = {
        kind: 'manifest', format: 'runeditrun-portability', version: 2, product, schema, exportedAt,
        tables: [{ ...table, columns: [{ name: 'venue', type: 'TEXT', notnull: 0, pk: 0 }], dependencies: [], count: 1, rowidAlias: 'rowid' }],
        objects: [], payloads: [], requiredConfiguration: [], excludedColumns: {}, partCount: 1,
        ...checkpoint, ...overrides,
      }
      const row = { kind: 'row', table: table.name, index: 0, row: { venue }, rowid }
      const part = await makePart(0, [row])
      const content = new ContentVerifier(manifest), archive = new ArchiveVerifier(manifest)
      content.add(row)
      archive.add(part)
      const closing = { kind: 'closing', partCount: 1, contentHash: content.digest(), archiveHash: archive.digest() }
      await writeFile(path, [manifest, part, closing].map(record => JSON.stringify(record)).join('\n') + '\n')
    }
    const compare = () => spawnSync(process.execPath, ['scripts/compare-backups.mjs', original, restored], { encoding: 'utf8' })
    await archive(original)
    await archive(restored, { exportedAt: '2026-12-01T00:00:00Z' })
    const match = compare()
    assert.equal(match.status, 0, match.stderr)
    assert.match(match.stdout, /1 rows/)
    for (const change of [{ rowid: 9 }, { epoch: 2 }, { journal: [] }, { sourceIdentity: 'another-installation' }, { venue: 'Fitzroy' }]) {
      await archive(restored, change)
      const result = compare()
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, /contents or erasure checkpoints differ/)
    }
    await writeFile(restored, '{\n')
    assert.equal(compare().status, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
