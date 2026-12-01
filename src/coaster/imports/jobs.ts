import { applyD1ImportBatches, canonicalJson, createD1ImportJob, planD1Import, readD1ImportJob, readD1ImportOriginals, readD1ImportUndoReport, resumeD1Import, sha256, undoD1Import, type D1ImportContext } from '../../modules/import-kit/src/d1/index';
import { authority, need } from '../session';
import { requireBusiness } from '../settings';
import { Fault, requireThat, type Actor, type Data } from '../types';
import { expensifySource, NAMESPACE } from './expensify';
import { reviewExpensifyOverlap, expensifyCurrentView } from './expensify-current-view';
import { HISTORY_SOURCES, cardSource, type CardSource } from './cards';
import { reviewSageHistory } from './sage';
import { historyTargetsFor } from './target';
import { configurationSource } from './configuration';
import { refuseErasedConcurSource } from './concur-custody';
import { concurSource } from './concur';
import { concurConfiguration } from './concur-policy';
import { nexoniaOverlaps } from './nexonia';
import { categories } from '../items';
import { event } from '../events';
import { createFx } from '../fx';

/** Jobs belong to the owner role, so a restored installation's owner can still resume or undo them. */
const PRINCIPAL = 'role:owner';

/** Each export profile imports under its own namespace. */
const NAMESPACES = [NAMESPACE, ...Object.keys(HISTORY_SOURCES), 'concur'];
const namespaceOf = (value: unknown) => { const ns = value === undefined || value === null || value === '' ? NAMESPACE : String(value); requireThat(NAMESPACES.includes(ns), 'Choose a supported import source'); return ns; };

function context(db: D1Database, actor: Actor, mappingVersion: string, namespace: string, timezone = 'UTC'): D1ImportContext {
  const guard = authority(actor, 'owner');
  return { destination: 'main', namespace, mappingVersion, reversalPolicy: 'preserve-conflicts', storage: { database: db as any, targets: historyTargetsFor(timezone) }, authorization: { principalId: PRINCIPAL, predicate: () => guard }, batchSize: 50, maxBatches: 4 } as D1ImportContext;
}

/** The context ERASURE-001 erases imported history through: every import shares the destination. */
export const erasureContext = (db: D1Database, actor: Actor) => context(db, actor, 'erasure', NAMESPACE);

/** Preview writes nothing; commit applies only the exact previewed bytes and mapping; undo reverses the job. */
export async function importAction(db: D1Database, actor: Actor, op: string, b: Data) {
  need(actor, 'owner');
  requireThat(actor.kind === 'person', 'Only the owner imports', 403);
  if (op === 'preview' || op === 'commit') {
    const business = await requireBusiness(db), namespace = namespaceOf(b.source), fx = createFx(!!business.fx_enabled, business.currency);
    if(namespace==='concur' && b.configuration===undefined){const active=new Set((await categories(db)).filter(c=>c.active).map(c=>c.id));requireThat(Object.values(b.mapping?.categories??{}).every(id=>typeof id==='string'&&active.has(id)), 'Map Concur expense types to active categories');}
    const currentView = namespace === NAMESPACE && b.mapping?.format === 'current-view';
    if (currentView) requireThat(b.configuration === undefined && b.receipts === undefined, 'Choose the Current view CSV on its own');
    const { source, mapping, summary } = currentView ? expensifyCurrentView(b.csv, b.filename, b.mapping, business.currency)
      : namespace==='concur' ? b.configuration!==undefined ? await concurConfiguration(db,b.configuration,b.mapping?.crosswalk,business.timezone) : await concurSource(b.csv,b.filename,b.mapping,b.receipts,business.currency,fx) : b.configuration !== undefined ? (requireThat(namespace === 'expensify' || ['certify','chromeriver','abacus'].includes(namespace), 'Choose an Expensify or Emburse configuration'), namespace === 'expensify' ? await concurConfiguration(db,b.configuration,b.mapping?.crosswalk,business.timezone,'expensify') : await configurationSource(db,namespace,b.configuration,b.mapping?.crosswalk)) : namespace === NAMESPACE ? expensifySource(b.csv, b.filename, b.mapping, business.currency, b.receipts) : await cardSource(namespace as CardSource, b.csv, b.filename, b.mapping, b.receipts, business.currency,fx);
    if (namespace === 'concur' || namespace === 'expensify') await refuseErasedConcurSource(db, source);
    if (namespace === 'nexonia') {
      await refuseErasedConcurSource(db, source, 'Nexonia');
      if (!summary.errors.length) Object.assign(summary, await nexoniaOverlaps(db, source, mapping));
    }
    const repeats = namespace === 'sage' ? await reviewSageHistory(db, source, mapping, summary.errors) : undefined;
    const ctx = context(db, actor, mapping.version, namespace, business.timezone), plan = await planD1Import(source, mapping, ctx);
    if (namespace === NAMESPACE && b.configuration === undefined && !summary.errors.length) {
      const overlap = await reviewExpensifyOverlap(db, plan);
      summary.errors.push(...overlap.errors);
      summary.warnings.push(...overlap.warnings);
    }
    // Bind explicit choices even when they produce identical effects. Keep the
    // kit's mapping version stable so unchanged rows can recur in other files.
    const fingerprint = currentView ? sha256(canonicalJson([plan.fingerprint, b.mapping])) : plan.fingerprint;
    const review = { fingerprint, mappingVersion: mapping.version, counts: plan.counts, summary: { ...summary, ...(repeats !== undefined ? { repeats } : {}) } };
    if (op === 'preview') return review;
    requireThat(!summary.errors.length && plan.counts.rejected === 0, 'Resolve the file errors before importing', 409);
    requireThat(b.fingerprint === fingerprint, 'The file or mapping changed since the preview; preview again', 409);
    // An undone import of the same file stays on record under its key; importing it again is a new operation.
    const undone = await db.prepare("SELECT COUNT(*) AS n FROM ik_jobs WHERE destination='main' AND namespace=? AND fingerprint=? AND state='undone'").bind(namespace, plan.fingerprint).first<{ n: number }>();
    const job = await createD1ImportJob(plan, { ...ctx, reviewedFingerprint: plan.fingerprint, operationKey: undone?.n ? `${plan.fingerprint}:${undone.n}` : plan.fingerprint });
    const applied = await applyD1ImportBatches(job.id, ctx).catch(error => {
      if (namespace === 'sage' && error instanceof Error && error.message === 'SOURCE_ID_CONTENT_CONFLICT') throw new Fault(409, 'Another import changed these Sage expenses. Preview the file again.');
      throw error;
    });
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
function ran(db: D1Database, actor: Actor, action: string, source: string, job: { id: string; state: string }, counts?: unknown) {
  return event(db, actor, action, {}, { job: job.id, source, state: job.state, ...counts ? { counts } : {} }).run();
}

export async function importJobs(db: D1Database) {
  return (await db.prepare(`SELECT id,namespace AS source,mapping_version AS mappingVersion,fingerprint,state,checkpoint,total FROM ik_jobs WHERE destination='main' AND namespace IN (${NAMESPACES.map(() => '?').join(',')}) ORDER BY rowid DESC`).bind(...NAMESPACES).all()).results;
}

export async function nexoniaOriginal(db: D1Database, actor: Actor, id: string) {
  need(actor, 'owner');
  requireThat(actor.kind === 'person', 'Only the owner downloads imports', 403);
  const job = await db.prepare("SELECT mapping_version FROM ik_jobs WHERE destination='main' AND namespace='nexonia' AND id=?")
    .bind(id).first<{ mapping_version: string }>();
  requireThat(job, 'Import job not found', 404);
  const [file] = await known(() => readD1ImportOriginals(id, context(db, actor, job.mapping_version, 'nexonia')));
  requireThat(file?.original.status === 'retained', 'The original Nexonia CSV is unavailable', 404);
  return new Response(Uint8Array.from(atob(file.original.base64), char => char.charCodeAt(0)), { headers: {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${file.name.replace(/[^\w.-]/g, '_')}"`,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  } });
}

export async function importedHistory(db: D1Database) {
  return (await db.prepare("SELECT kind,id,value FROM c_history WHERE destination='main' ORDER BY kind DESC, id").all<{ kind: string; id: string; value: string }>()).results.map(r => ({ kind: r.kind, id: r.id, ...JSON.parse(r.value) }));
}
