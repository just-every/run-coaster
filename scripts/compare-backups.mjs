import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { readArchive } from '@runeditrun/rer/modules/portability/format';

async function verify(path) {
  let manifest, closing;
  for await (const record of readArchive(Readable.toWeb(createReadStream(path)))) {
    if (record.kind === 'manifest') manifest = record;
    if (record.kind === 'closing') closing = record;
  }
  return { manifest, closing };
}

const paths = process.argv.slice(2);
if (paths.length !== 2) {
  console.error('Usage: node scripts/compare-backups.mjs original.rer restored.rer');
  process.exitCode = 2;
} else {
  try {
    const [original, restored] = await Promise.all(paths.map(verify));
    if (original.manifest.product !== restored.manifest.product ||
        original.closing.contentHash !== restored.closing.contentHash) {
      console.error('Both archives passed integrity checks. Their portable contents differ.');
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
