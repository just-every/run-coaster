import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { readArchive } from '@runeditrun/rer/modules/portability/format';

async function verify(path) {
  let manifest, closing;
  const rowIds = createHash('sha256');
  for await (const record of readArchive(Readable.toWeb(createReadStream(path)))) {
    if (record.kind === 'manifest') manifest = record;
    if (record.kind === 'closing') closing = record;
    if (record.kind === 'part') {
      for (const item of record.items) {
        // The archive content hash verifies cells, but omits keyless row IDs.
        if (item.kind === 'row' && item.rowid !== undefined) {
          rowIds.update(JSON.stringify([item.table, item.index, item.rowid]) + '\n');
        }
      }
    }
  }
  return { manifest, contentHash: closing.contentHash, rowIds: rowIds.digest('hex') };
}

const paths = process.argv.slice(2);
if (paths.length !== 2) {
  console.error('Usage: node scripts/compare-backups.mjs original.rer restored.rer');
  process.exitCode = 2;
} else {
  try {
    const [original, restored] = await Promise.all(paths.map(verify));
    const checkpoint = ({ manifest }) => JSON.stringify([manifest.sourceIdentity, manifest.epoch, [...manifest.journal].sort()]);
    if (original.manifest.product !== restored.manifest.product ||
        original.contentHash !== restored.contentHash || original.rowIds !== restored.rowIds ||
        checkpoint(original) !== checkpoint(restored)) {
      console.error('Both archives passed integrity checks. Their portable contents or erasure checkpoints differ.');
      process.exitCode = 1;
    } else {
      const { tables, objects, payloads } = original.manifest;
      const rows = tables.reduce((total, table) => total + table.count, 0);
      console.log(`Portable contents match (${rows} rows, ${objects.length} stored objects, ${payloads.length} payloads).`);
    }
  } catch {
    console.error('Could not read and verify both archives. Check the paths and keep the original archive.');
    process.exitCode = 2;
  }
}
