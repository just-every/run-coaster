import { Buffer } from 'node:buffer';
import { sha256 } from '../../modules/import-kit/src/d1/index';
import { need } from '../session';
import { requireThat, type Actor, type Data } from '../types';

export async function ownExpensifyHistory(db: D1Database, actor: Actor) {
  need(actor, 'employee');
  const { results } = await db.prepare(`SELECT kind,id,value FROM c_history
    WHERE destination='main' AND kind IN ('report','expense') AND json_extract(value,'$.source')='expensify'
    AND json_extract(value,'$.employee')=? ORDER BY kind DESC,id`).bind(actor.email).all<{kind: string; id: string; value: string}>();
  return { history: results.map(row => ({ kind: row.kind, id: row.id, ...JSON.parse(row.value) })) };
}

/** Join the current, visible expense to its own import original in one read. */
export async function expensifyReceipt(db: D1Database, actor: Actor, transaction: string) {
  need(actor, 'employee');
  const { results } = await db.prepare(`SELECT h.value,o.bytes,o.size,o.sha256,s.version,c.ordinal,c.bytes AS chunk
    FROM c_history h
    JOIN ik_provenance p ON p.destination=h.destination AND p.target_kind=h.kind AND p.target_id=h.id
      AND p.reversed=0 AND json_extract(p.record_json,'$.appliedRevision')=h.revision
    JOIN ik_originals o ON o.job_id=p.job_id AND o.kind='artifact'
      AND o.name=json_extract(h.value,'$.receipt.name') AND o.sha256=json_extract(h.value,'$.receipt.sha256')
    JOIN ik_original_sets s ON s.job_id=o.job_id AND s.version IN (1,2,3)
    LEFT JOIN ik_d1_original_chunks c ON c.job_id=o.job_id AND c.kind=o.kind AND c.original_key=o.original_key
    WHERE h.destination='main' AND h.kind='expense' AND h.id=? AND json_extract(h.value,'$.source')='expensify'
      AND (?=1 OR json_extract(h.value,'$.employee')=?) ORDER BY c.ordinal`)
    .bind(`expensify:expense:${transaction}`, Number(actor.roles.owner && !actor.delegate), actor.email).all<Data>();
  const first = results[0];
  requireThat(first && (first.bytes !== null || first.chunk !== null), 'Receipt original unavailable', 404);
  const chunks = results.map(row => row.chunk);
  const bytes = first.bytes !== null ? Buffer.from(first.bytes)
    : first.version === 3 ? Buffer.from(chunks.join(''), 'base64') : Buffer.concat(chunks.map(chunk => Buffer.from(chunk)));
  requireThat(bytes.length === first.size && sha256(bytes) === first.sha256, 'The retained receipt failed its integrity check', 409);
  const receipt = JSON.parse(first.value).receipt;
  const encodedName = encodeURIComponent(receipt.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
  return new Response(Uint8Array.from(bytes), { headers: { 'content-type': receipt.mediaType, 'content-disposition': `attachment; filename*=UTF-8''${encodedName}` } });
}
