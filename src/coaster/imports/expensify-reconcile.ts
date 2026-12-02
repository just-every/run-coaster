import { canonicalJson, sha256, type ImportPlan, type SourceBundle } from '../../modules/import-kit/src/d1/index';
import { loadPlans } from '../../modules/import-kit/src/d1/plans';
import { sourceIdentity } from '../../modules/import-kit/src/provenance/identity';
import { expensifyMemberIdentity } from './expensify-policy';
import { requireThat, type Data } from '../types';

function reportTransactions(source: SourceBundle) {
  const ids = new Map<string, string[]>();
  for (const record of source.records) {
    if (record.kind !== 'expense') continue;
    const id = (record.payload as Data).reportID;
    if (typeof id !== 'string') continue; // An erased source record is a tombstone.
    const report = id.trim();
    const expenses = ids.get(report) ?? [];
    expenses.push(record.sourceId);
    ids.set(report, expenses);
  }
  for (const expenses of ids.values()) expenses.sort();
  return ids;
}

/** The report's source claim must bind its exact expense set, including across overlapping jobs. */
export async function bindExpensifyReports(db: D1Database, source: SourceBundle) {
  const reports = source.records.filter(record => record.kind === 'report');
  const people = new Set<string>();
  for (const report of reports) {
    const head = report.payload as Data;
    for (const email of [head.accountEmail, head.managerEmail]) if (email) people.add(expensifyMemberIdentity(email.toLowerCase()));
  }
  const memberGuard = { sql: "NOT EXISTS (SELECT 1 FROM ik_d1_erased_sources WHERE destination='main' AND identity IN (SELECT value FROM json_each(?)))", params: [JSON.stringify([...people])] };
  requireThat(await db.prepare('SELECT ' + memberGuard.sql + ' AS allowed').bind(...memberGuard.params).first('allowed'), 'The report names an erased member. Remove their identifying data before importing.', 409);

  const identities = reports.map(record => sourceIdentity('main', 'expensify', 'report', record.sourceId));
  const { results } = await db.prepare(`SELECT s.identity,s.source_hash,s.job_id FROM ik_sources s
    JOIN ik_jobs j ON j.id=s.job_id WHERE j.destination='main' AND j.namespace='expensify'
    AND s.identity IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(identities)).all<{identity:string; source_hash:string; job_id:string}>();
  const existing = new Map(results.map(row => [row.identity, row]));
  const legacy = new Set<string>();
  reports.forEach((record, i) => {
    const prior = existing.get(identities[i]);
    if (prior?.source_hash === record.payloadHash) legacy.add(prior.job_id);
  });
  const previous = new Map<string, Map<string, string[]>>();
  if (legacy.size) {
    // Before the manifest was included in the report hash, its original plan still listed every expense.
    const jobs = await db.prepare("SELECT id,plan_json FROM ik_jobs WHERE destination='main' AND namespace='expensify' AND id IN (SELECT value FROM json_each(?))").bind(JSON.stringify([...legacy])).all();
    for (const [id, plan] of await loadPlans(jobs.results, db as any)) previous.set(id, reportTransactions(plan.source));
  }
  const byReport = reportTransactions(source);
  reports.forEach((record, i) => {
    const expenses = byReport.get(record.sourceId) ?? [];
    const prior = existing.get(identities[i]);
    if (prior?.source_hash === record.payloadHash && canonicalJson(previous.get(prior.job_id)?.get(record.sourceId) ?? []) === canonicalJson(expenses)) return;
    record.payload = { ...record.payload as Data, transactionSetHash: sha256(canonicalJson(expenses)) };
    record.payloadHash = sha256(canonicalJson(record.payload));
  });
  return memberGuard;
}

/** Use the same source, mapping and effect hashes that the import kit checks at publication. */
export async function expensifyConflicts(db: D1Database, plan: ImportPlan) {
  const { results } = await db.prepare(`SELECT s.identity,s.source_hash,s.mapping_version,s.effects_hash FROM ik_sources s
    JOIN ik_jobs j ON j.id=s.job_id WHERE j.destination=? AND j.namespace=?
    AND s.identity IN (SELECT value FROM json_each(?))`).bind(plan.destination, plan.namespace, JSON.stringify(plan.entries.map(e => e.identity))).all<Data>();
  const prior = new Map(results.map(row => [row.identity, row]));
  return plan.entries.flatMap(entry => {
    const row = prior.get(entry.identity);
    if (!row || (row.source_hash === entry.source.payloadHash && row.mapping_version === plan.mappingVersion && row.effects_hash === sha256(canonicalJson(entry.effects)))) return [];
    return [{ severity: 'error' as const, code: 'EXISTING_SOURCE_CONFLICT', kind: entry.source.kind, sourceId: entry.source.sourceId,
      location: entry.source.location, message: `Row ${entry.source.location.row}: the ${entry.source.kind} conflicts with an existing import. Review the earlier job before importing.` }];
  });
}

/** Field redaction uses exact source strings. Discover the spellings used by older exports
 * and fence that inventory in the same transaction that erases the person. */
export async function expensifyErasureFields(db: D1Database, address: string) {
  const inventory = "SELECT id,fingerprint FROM ik_jobs WHERE destination='main' AND namespace='expensify'";
  const { results: jobs } = await db.prepare(inventory).all<{ id: string; fingerprint: string }>();
  const spellings = new Map<string, Set<string>>([['accountEmail', new Set()], ['managerEmail', new Set()]]);
  for (const job of jobs) {
    const row = await db.prepare("SELECT id,plan_json FROM ik_jobs WHERE destination='main' AND namespace='expensify' AND id=? AND fingerprint=?")
      .bind(job.id, job.fingerprint).first();
    requireThat(row, 'The import changed during erasure. Try again.', 409);
    const plan = (await loadPlans([row], db as any)).get(job.id)!;
    for (const record of plan.source.records) {
      if (!['report', 'expense'].includes(record.kind)) continue;
      for (const [field, values] of spellings) {
        const value = (record.payload as Data)[field];
        if (typeof value === 'string' && value !== address && value.trim().toLowerCase() === address) values.add(value);
      }
    }
  }
  return {
    fields: [...spellings].flatMap(([field, values]) => [...values].map(value => ({ path: [field], value, optional: true }))),
    guard: {
      sql: `(SELECT count(*) FROM (${inventory}))=? AND NOT EXISTS (SELECT * FROM (${inventory}) EXCEPT SELECT value->>'id',value->>'fingerprint' FROM json_each(?))`,
      params: [jobs.length, JSON.stringify(jobs)],
    },
  };
}
