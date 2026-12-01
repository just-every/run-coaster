/** Headers for the Sage Expense Management Business Expenses custom CSV. */
export const SAGE_EXPENSE_PROFILE = {
  label: 'Sage Expense Management',
  id: 'Expense ID',
  date: 'Date of Spend',
  employee: 'Employee Email',
  merchant: 'Merchant',
  amount: 'Amount',
  currency: 'Currency',
  memo: 'Purpose',
  category: 'Category',
  report: 'Report Number',
  status: 'State',
} as const;
import { canonicalJson, sha256, type ImportMapping, type SourceBundle } from '../../modules/import-kit/src/d1/index';
import { sourceIdentity } from '../../modules/import-kit/src/provenance/identity';
import { requireThat } from '../types';


/** The kit verifies the same source and effect hashes again when it applies each batch. */
export async function reviewSageHistory(db: D1Database, source: SourceBundle, mapping: ImportMapping, errors: string[]) {
  const records = new Map(source.records.map(record => [sourceIdentity('main', 'sage', record.kind, record.sourceId), record]));
  const { results } = await db.prepare(`SELECT s.identity, s.source_hash, s.mapping_version, s.effects_hash, e.identity AS erased
    FROM json_each(?) AS ids
    LEFT JOIN ik_sources AS s ON s.identity = ids.value
    LEFT JOIN ik_d1_erased_sources AS e ON e.destination = 'main' AND e.identity = ids.value
    WHERE s.identity IS NOT NULL OR e.identity IS NOT NULL
    ORDER BY CAST(ids.key AS INTEGER)`).bind(JSON.stringify([...records.keys()])).all<{
    identity: string; source_hash: string; mapping_version: string; effects_hash: string; erased: string | null;
  }>();
  requireThat(!results.some(row => row.erased), 'This Sage export contains erased records and cannot be imported again', 409);
  if (errors.length) return 0;

  // Earlier Sage jobs used a version tied to their entire file. Reuse that version
  // when the overlapping rows all belong to the same version and still match exactly.
  const priorVersion = results[0]?.mapping_version;
  let repeats = 0;
  for (const row of results) {
    const record = records.get(row.identity)!;
    const effectsHash = sha256(canonicalJson(mapping.map(record).effects));
    let reason = '';
    if (row.source_hash !== record.payloadHash || row.effects_hash !== effectsHash) {
      reason = 'This Expense ID was imported with different data. Remove this row from the export or undo its earlier import before replacing it.';
    } else if (row.mapping_version !== priorVersion) {
      reason = 'This expense was imported with a different mapping. Remove this already imported row or export it separately.';
    } else repeats++;
    if (reason) {
      const message = `Row ${record.location.row}: ${reason}`;
      errors.push(message);
      source.diagnostics.push({ severity: 'error', code: 'SAGE_EXPENSE_CONFLICT', message, kind: record.kind, sourceId: record.sourceId, location: record.location });
    }
  }
  if (priorVersion && !errors.length) mapping.version = priorVersion;
  return repeats;
}
