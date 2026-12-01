import type { Bindings } from '../auth.server';
import { claimState, loadClaim, visible } from './claims';
import { event } from './events';
import { claimReceiptBytes } from './receipts/claim-storage';
import { base64 } from './receipts/reading/media';
import { all, authority, commit, sha256Hex, type Sql } from './session';
import { Fault, requireThat, type Actor, type Data } from './types';

const approved = ['approved', 'batched', 'reimbursed'];
const requestTimeout = 10_000;
const retryAfter = 30_000;
const mappingKey = (customer: string, project: string) => JSON.stringify([customer, project]);
const opaqueId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

type Connection = { url: URL; token: string; projects: Map<string, string> };
type Handoff = {
  item_id: string; claim_id: string; destination_hash: string; project_id: string; payload_hash: string;
  status: 'pending' | 'failed' | 'sent'; attempt: number; attempted_at: number; remote_id: string | null; error: string | null;
};
type Receipt = { name: string; mediaType: string; size: number; sha256: string };
type Original = Receipt & { base64: string };
type FrozenReceipt = { id: string; evidence: Receipt };
type Expense = {
  sourceId: string; projectId: string; date: string; merchant: string; description: string;
  amountMinor: number; salesTaxMinor: number; currency: string; billable: true; receipt: Receipt | null;
};

function connection(env: Bindings): Connection | null {
  const { GAUGE_HANDOFF_URL: address, GAUGE_HANDOFF_TOKEN: token, GAUGE_HANDOFF_PROJECTS: mappings } = env;
  if (!address || !token || !mappings || !/^[A-Za-z0-9_.~+\/=-]+$/.test(token)) return null;
  try {
    const url = new URL(address);
    const loopback = env.AUTH_LOCAL === 'true' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
        url.username || url.password || url.search || url.hash || url.origin === env.AUTH_ORIGIN) return null;
    const rows = JSON.parse(mappings);
    if (!Array.isArray(rows) || !rows.length) return null;
    const projects = new Map<string, string>();
    for (const row of rows) {
      if (typeof row?.customer !== 'string' || !row.customer.trim() || row.customer.length > 200 ||
          typeof row.project !== 'string' || row.project.length > 200 ||
          typeof row.projectId !== 'string' || !opaqueId.test(row.projectId)) return null;
      const key = mappingKey(row.customer.trim(), row.project.trim());
      if (projects.has(key)) return null;
      projects.set(key, row.projectId);
    }
    return { url, token, projects };
  } catch {
    return null;
  }
}

const canSendGauge = (actor: Actor) => actor.kind === 'person' && actor.roles.finance && !actor.delegate && !actor.publicCredential && !actor.doorCredential;

async function billableItems(db: D1Database, claimId: string, revision: number): Promise<Data[]> {
  const row = await db.prepare('SELECT snapshot FROM c_revisions WHERE claim_id=? AND revision=?').bind(claimId, revision).first<{ snapshot: string }>();
  requireThat(row, 'The approved expense revision is missing', 409);
  return (JSON.parse(row.snapshot).items as Data[]).filter(item => item.billable && !item.card_personal);
}

async function handoffs(db: D1Database, items: Data[]) {
  const rows = await db.prepare('SELECT * FROM c_gauge_handoffs WHERE item_id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(items.map(item => item.id))).all<Handoff>();
  return new Map(rows.results.map(row => [row.item_id, row]));
}

export async function gaugeStatus(env: Bindings, actor: Actor, id: string) {
  requireThat(canSendGauge(actor), 'Finance access in your own session is required', 403);
  const claim = await loadClaim(env.DB, id);
  visible(actor, claim);
  if (!approved.includes(claim.status)) return null;
  const items = await billableItems(env.DB, id, claim.revision);
  if (!items.length) return null;
  const config = connection(env), saved = await handoffs(env.DB, items);
  return {
    version: claim.version,
    destination: config?.url.origin ?? null,
    expenses: items.map(item => {
      const row = saved.get(item.id);
      return {
        id: item.id, merchant: item.merchant, customer: item.customer, project: item.project,
        projectId: row?.project_id ?? config?.projects.get(mappingKey(item.customer, item.project ?? '')) ?? null,
        status: row?.status ?? 'ready', remoteId: row?.remote_id ?? null, error: row?.error ?? null,
      };
    }),
  };
}

async function frozenReceipt(db: D1Database, claimId: string, item: Data): Promise<FrozenReceipt | null> {
  const id = item.receipt?.id ?? item.receipt_id;
  if (!id) return null;
  const row = await db.prepare('SELECT id,name,media_type,size,sha256 FROM c_receipts WHERE id=? AND claim_id=?')
    .bind(id, claimId).first<Data>();
  requireThat(row && (!item.receipt || ['name', 'media_type', 'size', 'sha256'].every(key => row[key] === item.receipt[key])), 'The approved receipt evidence is missing or changed', 409);
  return { id, evidence: { name: row.name, mediaType: row.media_type, size: row.size, sha256: row.sha256 } };
}

async function encodedOriginal(env: Bindings, claimId: string, receipt: FrozenReceipt): Promise<Original> {
  const row = await env.DB.prepare('SELECT * FROM c_receipts WHERE id=? AND claim_id=?').bind(receipt.id, claimId).first<Data>();
  requireThat(row, 'The approved receipt original is missing', 409);
  const bytes = await claimReceiptBytes(env.DB, row, env.COASTER_RECEIPTS);
  requireThat(bytes.length === receipt.evidence.size && await sha256Hex(bytes) === receipt.evidence.sha256, 'The approved receipt original failed its integrity check', 409);
  return { ...receipt.evidence, base64: base64(bytes) };
}

async function sendExpense(config: Connection, expense: Expense, receipt: Original | null) {
  let response: Response;
  try {
    response = await fetch(config.url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(requestTimeout),
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json', 'idempotency-key': expense.sourceId },
      body: JSON.stringify({ ...expense, receipt }),
    });
  } catch {
    throw new Fault(502, 'Gauge did not confirm delivery. Check the connection and retry.');
  }
  if (response.status !== 200 && response.status !== 201) {
    await response.body?.cancel().catch(() => {});
    throw new Fault(502, `Gauge did not confirm the expense (HTTP ${response.status}). Check the receiver and retry.`);
  }
  const result: Data | null = await response.json<Data>().catch(() => null);
  requireThat(result?.sourceId === expense.sourceId && result.projectId === expense.projectId &&
    result.receiptSha256 === (receipt?.sha256 ?? null) && typeof result.expenseId === 'string' && opaqueId.test(result.expenseId),
  'Gauge did not confirm the same expense, project and receipt. Check the receiver and retry.', 502);
  return result.expenseId as string;
}

export async function sendGauge(env: Bindings, actor: Actor, id: string, data: Data) {
  requireThat(canSendGauge(actor), 'Finance access in your own session is required', 403);
  const db = env.DB, auth = authority(actor, 'finance'), claim = await loadClaim(db, id);
  visible(actor, claim);
  requireThat(approved.includes(claim.status), 'Only approved expenses can go to Gauge', 409);
  requireThat(claim.version === data.version, 'This claim changed; reload before trying again', 409);
  const items = await billableItems(db, id, claim.revision);
  requireThat(items.length, 'This approved claim has no billable expenses', 409);
  const saved = await handoffs(db, items);
  const outstanding = items.filter(item => saved.get(item.id)?.status !== 'sent');
  if (!outstanding.length) return gaugeStatus(env, actor, id);
  const config = connection(env);
  requireThat(config, 'Ask the owner to configure the Gauge receiver and project mappings', 409);
  const destination = await sha256Hex(config.url.href);

  // Check every destination and frozen receipt before making the first outbound request.
  const plan = await Promise.all(outstanding.map(async item => {
    const projectId = config.projects.get(mappingKey(item.customer, item.project ?? ''));
    requireThat(projectId, 'Map every billable customer and project to a Gauge project before sending', 409);
    const receipt = await frozenReceipt(db, id, item);
    const expense: Expense = {
      sourceId: `coaster-${item.id}`, projectId, date: item.spent_on, merchant: item.merchant,
      description: item.description, amountMinor: item.amount_minor, salesTaxMinor: item.sales_tax_minor ?? 0,
      currency: claim.currency, billable: true, receipt: receipt?.evidence ?? null,
    };
    const payload = await sha256Hex(JSON.stringify(expense)), previous = saved.get(item.id);
    requireThat(!previous || (previous.claim_id === id && previous.destination_hash === destination && previous.payload_hash === payload),
      'A previous attempt used different expense details or a different Gauge destination. Reconcile that attempt before sending.', 409);
    requireThat(previous?.status !== 'pending' || previous.attempted_at + retryAfter <= Date.now(),
      'A Gauge handoff is in progress. Reload and retry in a moment.', 409);
    return { item, receipt, expense, payload, previous };
  }));

  for (const { item, receipt, expense, payload, previous } of plan) {
    const original = receipt && await encodedOriginal(env, id, receipt);
    const attempt = (previous?.attempt ?? 0) + 1;
    const unchanged: Sql = previous
      ? { sql: 'EXISTS(SELECT 1 FROM c_gauge_handoffs WHERE item_id=? AND attempt=? AND status=?)', params: [item.id, previous.attempt, previous.status] }
      : { sql: 'NOT EXISTS(SELECT 1 FROM c_gauge_handoffs WHERE item_id=?)', params: [item.id] };
    const reservation = db.prepare(`INSERT INTO c_gauge_handoffs
      (item_id,claim_id,revision,destination_hash,project_id,payload_hash,status,attempt,attempted_at)
      VALUES(?,?,?,?,?,?,'pending',?,?) ON CONFLICT(item_id) DO UPDATE SET
      status='pending',attempt=excluded.attempt,attempted_at=excluded.attempted_at,error=NULL`)
      .bind(item.id, id, claim.revision, destination, expense.projectId, payload, attempt, Date.now());
    await commit(db, all(auth, claimState(id, claim.version, approved), unchanged), [reservation]);

    let remoteId: string | null = null, failure: Fault | null = null;
    try {
      remoteId = await sendExpense(config, expense, original);
    } catch (error) {
      if (!(error instanceof Fault)) throw error;
      failure = error;
    }
    const pending = { sql: "EXISTS(SELECT 1 FROM c_gauge_handoffs WHERE item_id=? AND attempt=? AND status='pending')", params: [item.id, attempt] };
    await commit(db, all(auth, pending), [
      db.prepare('UPDATE c_gauge_handoffs SET status=?,remote_id=?,error=? WHERE item_id=?')
        .bind(failure ? 'failed' : 'sent', remoteId, failure?.message ?? null, item.id),
      event(db, actor, failure ? 'gauge-handoff-failed' : 'gauge-handoff-sent', { claim: id }, { item: item.id, revision: claim.revision }),
    ]);
    if (failure) throw failure;
  }
  return gaugeStatus(env, actor, id);
}
