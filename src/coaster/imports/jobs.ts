import { applyD1ImportBatches, createD1ImportJob, planD1Import, readD1ImportJob, readD1ImportOriginals, readD1ImportUndoReport, resumeD1Import, undoD1Import, type D1ImportContext } from '../../modules/import-kit/src/d1/index';
import { all, authority, commit, need, type Sql } from '../session';
import { requireBusiness } from '../settings';
import { Fault, now, requireThat, uid, type Actor, type Data } from '../types';
import { expensifySource, NAMESPACE } from './expensify';
import { bindExpensifyReports, expensifyConflicts } from './expensify-reconcile';
import { expensifyPolicy } from './expensify-policy';
import { HISTORY_SOURCES, cardSource, type CardSource } from './cards';
import { historyTargetsFor } from './target';
import { configurationSource } from './configuration';
import { refuseErasedConcurSource } from './concur-custody';
import { concurSource } from './concur';
import { concurConfiguration } from './concur-policy';
import { categories } from '../items';
import { createFx } from '../fx';

/** Jobs belong to the owner role, so a restored installation's owner can still resume or undo them. */
const PRINCIPAL = 'role:owner';

/** Each kit imports under its own namespace: Expensify reports (COA-011), one card tool's charges (MOVE-004) or one
 * Emburse product's expenses (MOVE-003). */
const NAMESPACES = [NAMESPACE, ...Object.keys(HISTORY_SOURCES), 'concur'];
const namespaceOf = (value: unknown) => { const ns = value === undefined || value === null || value === '' ? NAMESPACE : String(value); requireThat(NAMESPACES.includes(ns), 'Import from Expensify, Ramp, Brex, Navan, Certify, Chrome River or Abacus'); return ns; };

function context(db: D1Database, actor: Actor, mappingVersion: string, namespace: string, timezone = 'UTC', sourceGuard?: Sql): D1ImportContext {
  const auth = authority(actor, 'owner');
  const guard = sourceGuard ? all(auth, sourceGuard) : auth;
  return { destination: 'main', namespace, mappingVersion, reversalPolicy: 'preserve-conflicts', storage: { database: db as any, targets: historyTargetsFor(timezone) }, authorization: { principalId: PRINCIPAL, predicate: () => guard }, batchSize: 50, maxBatches: 4 } as D1ImportContext;
}

/** The context ERASURE-001 erases imported history through: every import shares the destination. */
export const erasureContext = (db: D1Database, actor: Actor) => context(db, actor, 'erasure', NAMESPACE);

/** Preview writes nothing; commit applies only the exact previewed bytes and mapping; undo reverses the job. */
export async function importAction(db: D1Database, actor: Actor, op: string, b: Data) {
  need(actor, 'owner');
  requireThat(actor.kind === 'person', 'Only the owner imports', 403);
  if ((op === 'preview' || op === 'commit') && b.policyExport !== undefined) {
    requireThat(namespaceOf(b.source) === NAMESPACE && b.csv === undefined && b.configuration === undefined && b.receipts === undefined, 'Send the Expensify policy export separately');
    return expensifyPolicy(db, actor, op, b);
  }
  if (op === 'preview' || op === 'commit') {
    const business = await requireBusiness(db), namespace = namespaceOf(b.source), fx = createFx(!!business.fx_enabled, business.currency);
    if(namespace==='concur' && b.configuration===undefined){const active=new Set((await categories(db)).filter(c=>c.active).map(c=>c.id));requireThat(Object.values(b.mapping?.categories??{}).every(id=>typeof id==='string'&&active.has(id)), 'Map Concur expense types to active categories');}
    const { source, mapping, summary } = namespace==='concur' ? b.configuration!==undefined ? await concurConfiguration(db,b.configuration,b.mapping?.crosswalk,business.timezone) : await concurSource(b.csv,b.filename,b.mapping,b.receipts,business.currency,fx) : b.configuration !== undefined ? (requireThat(namespace === 'expensify' || ['certify','chromeriver','abacus'].includes(namespace), 'Choose an Expensify or Emburse configuration'), namespace === 'expensify' ? await concurConfiguration(db,b.configuration,b.mapping?.crosswalk,business.timezone,'expensify') : await configurationSource(db,namespace,b.configuration,b.mapping?.crosswalk)) : namespace === NAMESPACE ? expensifySource(b.csv, b.filename, b.mapping, business.currency, b.receipts) : await cardSource(namespace as CardSource, b.csv, b.filename, b.mapping, b.receipts, business.currency,fx);
    if (namespace === 'concur' || namespace === 'expensify') await refuseErasedConcurSource(db, source);
    const integration = namespace === NAMESPACE && b.csv !== undefined && b.mapping?.format === 'integration-server';
    const sourceGuard = integration && !summary.errors.length ? await bindExpensifyReports(db, source) : undefined;
    const ctx = context(db, actor, mapping.version, namespace, business.timezone, sourceGuard);
    let plan = await planD1Import(source, mapping, ctx);
    if (integration && 'reconciliation' in summary && summary.reconciliation && !summary.errors.length) {
      const conflicts = await expensifyConflicts(db, plan);
      if (conflicts.length) {
        summary.diagnostics!.push(...conflicts);
        summary.errors.push(...conflicts.map(d => d.message));
        plan = await planD1Import(source, {
          version: mapping.version, map: () => ({ effects: [], rejection: 'Resolve the overlapping import before committing' }),
        }, ctx);
        for (const count of Object.values(summary.reconciliation)) {
          count.carried = 0;
          count.notCarried = count.input;
        }
      }
    }
    const review = { fingerprint: plan.fingerprint, mappingVersion: mapping.version, counts: plan.counts, summary };
    if (op === 'preview') return review;
    requireThat(!summary.errors.length && plan.counts.rejected === 0, 'Resolve the file errors before importing', 409);
    requireThat(b.fingerprint === plan.fingerprint, 'The file or mapping changed since the preview; preview again', 409);
    // An undone import of the same file stays on record under its key; importing it again is a new operation.
    const undone = await db.prepare("SELECT COUNT(*) AS n FROM ik_jobs WHERE destination='main' AND namespace=? AND fingerprint=? AND state='undone'").bind(namespace, plan.fingerprint).first<{ n: number }>();
    const job = await createD1ImportJob(plan, { ...ctx, reviewedFingerprint: b.fingerprint, operationKey: undone?.n ? `${plan.fingerprint}:${undone.n}` : plan.fingerprint });
    const applied = await applyD1ImportBatches(job.id, ctx);
    await ran(db, actor, 'import-committed', namespace, applied, plan.counts);
    return { ...review, job: applied };
  }
  requireThat(typeof b.id === 'string' && typeof b.mappingVersion === 'string', 'Import job and mapping version are required');
  const ctx = context(db, actor, b.mappingVersion, namespaceOf(b.source), (await requireBusiness(db)).timezone);
  const id = b.id;
  if (op === 'resume') { const job = await known(() => resumeD1Import(id, ctx)); await ran(db, actor, 'import-resumed', namespaceOf(b.source), job); return { job }; }
  if (op === 'undo') { const job = await known(() => undoD1Import(id, ctx)); await ran(db, actor, 'import-undone', namespaceOf(b.source), job); return { job }; }
  if (op === 'status') return { job: await known(() => readD1ImportJob(id, ctx)), originals: await readD1ImportOriginals(id, ctx), undo: await readD1ImportUndoReport(id, ctx) };
  requireThat(false, 'Unknown import action', 404);
}

/** A job id the kit has never recorded is a 404, not a fault. */
async function known<T>(run: () => Promise<T>) {
  try { return await run(); } catch (error) { if ((error as Error)?.message === 'IMPORT_JOB_NOT_FOUND') throw new Fault(404, 'Import job not found'); throw error; }
}

/** Each import run appends one history line once the kit has recorded it, with the job's state as the kit left it (AUDIT-001). */
function ran(db: D1Database, actor: Actor, action: string, source: string, job: { id: string; state: string; checkpoint: number }, counts?: unknown) {
  const detail = { job: job.id, source, state: job.state, checkpoint: job.checkpoint, ...(actor.delegate ? { actingFor: actor.email } : {}), ...counts ? { counts } : {} };
  return commit(db, all(authority(actor, 'owner')), [
    db.prepare(`INSERT INTO c_events(id,seq,at,actor_email,action,detail)
      SELECT ?,(SELECT COALESCE(MAX(seq),0)+1 FROM c_events),?,?,?,?
      WHERE NOT EXISTS(SELECT 1 FROM c_events WHERE action=? AND json_extract(detail,'$.job')=?
        AND (?='import-committed' OR (json_extract(detail,'$.state')=? AND COALESCE(json_extract(detail,'$.checkpoint'),?)=?)))`)
      .bind(uid(), now(), actor.delegate?.email ?? actor.email, action, JSON.stringify(detail), action, job.id, action, job.state, job.checkpoint, job.checkpoint),
  ]);
}

export async function importJobs(db: D1Database) {
  return (await db.prepare(`SELECT id,namespace AS source,mapping_version AS mappingVersion,fingerprint,state,checkpoint,total FROM ik_jobs WHERE destination='main' AND namespace IN (${NAMESPACES.map(() => '?').join(',')}) ORDER BY rowid DESC`).bind(...NAMESPACES).all()).results;
}

export async function importedHistory(db: D1Database) {
  return (await db.prepare("SELECT kind,id,value FROM c_history WHERE destination='main' ORDER BY kind DESC, id").all<{ kind: string; id: string; value: string }>()).results.map(r => ({ kind: r.kind, id: r.id, ...JSON.parse(r.value) }));
}
