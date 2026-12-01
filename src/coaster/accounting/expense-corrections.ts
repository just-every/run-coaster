import { authority, commit, type Sql } from '../session';
import { can, rowAuthority } from '../permissions';
import { loadClaim, type Claim } from '../claims';
import { event } from '../events';
import { isoDate, now, requireThat, text, uid, type Actor, type Data } from '../types';

export type Correction = { id: string; claim_id: string; revision: number; item_id: string; allocation: number; sequence: number; before_code: string; after_code: string; reason: string; actor_email: string; on_behalf_of: string | null; at: string; posted_on: string | null };
export const correctionsFor = async (db: D1Database, claim: string) => (await db.prepare('SELECT c.*,j.posted_on FROM c_coding_corrections c LEFT JOIN c_card_ledger_adjustments j ON j.correction_id=c.id WHERE c.claim_id=? ORDER BY c.revision,c.item_id,c.allocation,c.sequence').bind(claim).all<Correction>()).results;
export function effectiveCode(rows: Correction[], revision: number, item: string, allocation: number, original: string) {
  return rows.filter(c => c.revision === revision && c.item_id === item && c.allocation === allocation).at(-1)?.after_code ?? original;
}
export const expenseAccount = (code: string, category: string) => `Expense · ${code ? code + ' ' : ''}${category}`;

/** Current reviewer, including the existing Full delegate boundary, before that reviewer decides. */
function correctionAuthority(actor: Actor, claim: Claim): Sql {
  if (can(actor, 'coding')) return rowAuthority(actor, 'coding');
  const auth = authority(actor, ['manager', 'finance']);
  return { sql: `(${auth.sql}) AND EXISTS(SELECT 1 FROM c_claims c WHERE c.id=? AND c.revision=? AND c.status='submitted' AND c.employee_email NOT IN (?,?) AND (
    EXISTS(SELECT 1 FROM c_workflow_tasks t JOIN c_members m ON m.email=t.email AND m.active=1 WHERE ((t.role='finance' AND m.is_finance=1) OR (t.role='manager' AND m.is_manager=1)) AND t.kind='claim' AND t.record_id=c.id AND t.revision=c.revision AND t.status='waiting' AND t.email=?) OR
    (NOT EXISTS(SELECT 1 FROM c_workflow_tasks t WHERE t.kind='claim' AND t.record_id=c.id AND t.revision=c.revision) AND c.approver_email=? AND EXISTS(SELECT 1 FROM c_members m WHERE m.email=c.approver_email AND m.active=1 AND m.is_manager=1))))`,
    params: [...auth.params, claim.id, claim.revision, actor.email, actor.delegate?.email ?? actor.email, actor.email, actor.email] };
}

/** Posting identity comes from the actual request's expenses, never a retained selection alone.
 * Legacy bills still in their batch can be identified from that batch's employee membership. */
const postingFacts = (claim: string, item: string): Sql => ({ sql: `SELECT json_group_array(json_object('id',id,'status',status,'payload',payload,'closed',closed,'ledger',ledger)) AS facts FROM (
 SELECT q.id,q.status,q.payload,EXISTS(SELECT 1 FROM c_accounting_periods p WHERE p.ledger='desktop' AND p.closed_at IS NOT NULL AND json_extract(q.payload,'$.date') BETWEEN p.start_on AND p.end_on) AND q.status='succeeded' AS closed,'desktop' AS ledger
 FROM c_qbd_requests q WHERE
 (q.kind='CreditCardChargeAdd' AND json_extract(q.payload,'$.claim')=? AND q.source='card:'||(SELECT card_charge_id FROM c_items WHERE id=? AND claim_id=?)) OR
 (q.kind='BillAdd' AND (EXISTS(SELECT 1 FROM json_each(q.payload,'$.expenses') e WHERE json_extract(e.value,'$.claim')=? AND json_extract(e.value,'$.item')=?) OR
 (json_type(q.payload,'$.expenses') IS NULL AND EXISTS(SELECT 1 FROM c_batch_claims bc JOIN c_claims c ON c.id=bc.claim_id JOIN c_items i ON i.claim_id=c.id WHERE bc.batch_id=json_extract(q.payload,'$.batch') AND c.employee_email=json_extract(q.payload,'$.employee') AND c.id=? AND i.id=?))))
 UNION ALL SELECT l.id,'succeeded',json_object('account',l.debit_account,'amount',l.amount_minor),1,'card' FROM c_card_ledger l JOIN c_items i ON i.card_charge_id=l.ref JOIN c_card_statements s ON s.id=l.statement_id WHERE i.claim_id=? AND i.id=? AND l.kind='purchase' AND s.closed_at IS NOT NULL
 ORDER BY id)`, params: [claim,item,claim,claim,item,claim,item,claim,item] });
const valueOf = async (db: D1Database, s: Sql) => (await db.prepare(s.sql).bind(...s.params).first<{facts:string}>())!.facts;

type CardPurchase = { id: string; item_id: string; card_id: string; statement_id: string; ref: string; closed_at: string; closed_through: string; amount_minor: number; debit_account: string };
async function closedCardPurchases(db: D1Database, claim: string) {
  return (await db.prepare(`SELECT l.id,i.id AS item_id,l.card_id,l.statement_id,l.ref,s.closed_at,l.amount_minor,l.debit_account,
    (SELECT MAX(period_end) FROM c_card_statements WHERE card_id=l.card_id AND closed_at IS NOT NULL) AS closed_through
    FROM c_items i JOIN c_card_ledger l ON l.ref=i.card_charge_id AND l.kind='purchase'
    JOIN c_card_statements s ON s.id=l.statement_id AND s.closed_at IS NOT NULL
    WHERE i.claim_id=? ORDER BY l.statement_id,l.seq`).bind(claim).all<CardPurchase>()).results;
}

/** Statement close writes a charge's splits in allocation order. Check the entire
 * split before using that order, since a draft may have been edited after close. */
function matchesPostedSplit(purchases: CardPurchase[], item: Data, revision: number, rows: Correction[]) {
  if (!purchases.length || purchases.length !== item.allocations.length) return false;
  return purchases.every((p, allocation) => {
    const part = item.allocations[allocation];
    if (p.ref !== item.card_charge_id || p.statement_id !== purchases[0].statement_id || p.amount_minor !== part.amount_minor) return false;
    const beforeClose = rows.filter(c => c.posted_on === null && c.at <= p.closed_at);
    return p.debit_account === expenseAccount(effectiveCode(beforeClose, revision, item.id, allocation, part.account_code), part.category_name);
  });
}

export async function cardCorrectionPeriods(db: D1Database, actor: Actor, claim: Claim, items: Data[], rows: Correction[]) {
  if (actor.kind !== 'person' || actor.publicCredential || !items.some(i => i.card_charge_id)
      || !['submitted', 'approved'].includes(claim.status) || claim.batch_id) return {};
  const auth = correctionAuthority(actor, claim);
  if (!await db.prepare(`SELECT 1 WHERE ${auth.sql}`).bind(...auth.params).first()) return {};
  const purchases = await closedCardPurchases(db, claim.id);
  return Object.fromEntries(items.flatMap(item => {
    const own = purchases.filter(p => p.item_id === item.id);
    return own.length ? [[item.id, { closedThrough: own[0].closed_through, canReplace: matchesPostedSplit(own, item, claim.revision, rows) }]] : [];
  }));
}

async function prepareCardAdjustment(db: D1Database, claim: Claim, item: Data, allocation: number, rows: Correction[], code: string, date: unknown) {
  requireThat(typeof date === 'string' && Number.isFinite(Date.parse(date)), 'Posting date must be a real date (YYYY-MM-DD)');
  const postedOn = isoDate(date, 'Posting date');
  const purchases = (await closedCardPurchases(db, claim.id)).filter(p => p.item_id === item.id);
  requireThat(matchesPostedSplit(purchases, item, claim.revision, rows), 'The submitted splits do not match the closed card posting', 409);
  const purchase = purchases[allocation];
  const latest = await db.prepare('SELECT sequence,posted_on,replacement_account FROM c_card_ledger_adjustments WHERE purchase_id=? ORDER BY sequence DESC LIMIT 1')
    .bind(purchase.id).first<{ sequence: number; posted_on: string; replacement_account: string }>();
  const replacement = expenseAccount(code, item.allocations[allocation].category_name);
  return { purchase, latest, sequence: (latest?.sequence ?? 0) + 1, postedOn, replacement };
}

export async function correctCoding(db: D1Database, actor: Actor, id: string, b: Data) {
  requireThat(actor.kind === 'person' && !actor.publicCredential, 'Use a native person session to correct accounting codes', 403);
  const claim = await loadClaim(db, id), auth = correctionAuthority(actor, claim);
  requireThat(await db.prepare(`SELECT 1 WHERE ${auth.sql}`).bind(...auth.params).first(), 'This correction needs finance, owner, bookkeeper or the waiting reviewer', 403);
  requireThat(['submitted','approved'].includes(claim.status) && !claim.batch_id, 'Take the claim out of its unreleased batch before correcting coding', 409);
  requireThat(b.version === claim.version && b.revision === claim.revision, 'The submitted revision changed; reload', 409);
  const revision = await db.prepare('SELECT snapshot FROM c_revisions WHERE claim_id=? AND revision=?').bind(id, claim.revision).first<{snapshot:string}>();
  const item = JSON.parse(revision!.snapshot).items.find((i: Data) => i.id === b.item);
  requireThat(item && Number.isInteger(b.allocation) && item.allocations[b.allocation], 'Choose an allocation from this submitted revision');
  const original = item.allocations[b.allocation].account_code, rows = await correctionsFor(db, id);
  const own = rows.filter(c => c.revision === claim.revision && c.item_id === item.id && c.allocation === b.allocation), sequence = own.at(-1)?.sequence ?? 0;
  requireThat(b.sequence === sequence, 'The account correction changed; reload', 409);
  const before = effectiveCode(rows, claim.revision, item.id, b.allocation, original), code = text(b.accountCode, 'Account code', 100), reason = text(b.reason, 'Correction reason', 1000);
  requireThat(code !== before, 'Choose a different account code', 409);
  const facts = postingFacts(id, item.id), observed = await valueOf(db, facts);
  const closed = (JSON.parse(observed) as Data[]).filter(p => p.closed);
  const dated = b.postedOn !== undefined;
  const state = (version: number, expectedSequence: number): Sql => ({ sql: `EXISTS(SELECT 1 FROM c_claims c WHERE c.id=? AND c.version=? AND c.revision=? AND c.status IN ('submitted','approved') AND c.batch_id IS NULL)
    AND NOT EXISTS(SELECT 1 FROM c_batch_claims WHERE claim_id=?)
    AND COALESCE((SELECT MAX(sequence) FROM c_coding_corrections WHERE claim_id=? AND revision=? AND item_id=? AND allocation=?),0)=?
    AND (SELECT snapshot FROM c_revisions WHERE claim_id=? AND revision=?)=? AND (${facts.sql})=?`,
    params: [id,version,claim.revision,id,id,claim.revision,item.id,b.allocation,expectedSequence,id,claim.revision,revision!.snapshot,...facts.params,observed] });
  const combine = (...checks: Sql[]): Sql => ({sql:[auth,...checks].map(s=>`(${s.sql})`).join(' AND '),params:[auth,...checks].flatMap(s=>s.params)});
  const beforeState = state(claim.version, sequence);
  const nativeClosed = closed.some(p => p.ledger === 'card');
  const lockedMessage = 'This expense has its own closed-period entry; use a dated reversal and new entry';
  const refuseNativeLock = async (message: string, postedOn: string | null, closedThrough?: string) => {
    await commit(db, combine(beforeState), [
      event(db, actor, 'card-correction-period-locked', {claim:id}, {
        revision: claim.revision, item: item.id, allocation: b.allocation, postedOn, closedThrough, channel: 'app',
      }),
    ]);
    requireThat(false, message, 409);
  };
  if (!dated && nativeClosed) await refuseNativeLock(lockedMessage, null);
  requireThat(!closed.length || dated, lockedMessage, 409);
  requireThat(!dated || (nativeClosed && closed.every(p => p.ledger === 'card')), 'A dated correction requires a closed native card posting without a closed connected ledger posting', 409);
  const adjustment = dated ? await prepareCardAdjustment(db, claim, item, b.allocation, rows, code, b.postedOn) : null;
  if (adjustment) {
    const { postedOn, purchase, latest, replacement } = adjustment;
    if (postedOn <= purchase.closed_through) {
      await refuseNativeLock(`Choose a posting date after the last closed card statement (${purchase.closed_through})`, postedOn, purchase.closed_through);
    }
    requireThat(!latest || postedOn >= latest.posted_on, 'Choose a posting date on or after the last correction to this split', 409);
    requireThat(replacement !== (latest?.replacement_account ?? purchase.debit_account), 'Choose a different posted account', 409);
  }
  const adjustmentState = (sequence: number): Sql[] => adjustment ? [{
    sql: `NOT EXISTS(SELECT 1 FROM c_card_statements WHERE card_id=? AND closed_at IS NOT NULL AND period_end>=?)
      AND COALESCE((SELECT MAX(sequence) FROM c_card_ledger_adjustments WHERE purchase_id=?),0)=?`,
    params: [adjustment.purchase.card_id,adjustment.postedOn,adjustment.purchase.id,sequence],
  }] : [];
  const condition = combine(beforeState, ...adjustmentState((adjustment?.sequence ?? 1)-1));
  condition.after = combine(state(claim.version+1, sequence+1), ...adjustmentState(adjustment?.sequence ?? 0));
  const correction = uid(), at = now();
  await commit(db, condition, [
    db.prepare('INSERT INTO c_coding_corrections(id,claim_id,revision,item_id,allocation,sequence,before_code,after_code,reason,actor_email,on_behalf_of,at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').bind(correction,id,claim.revision,item.id,b.allocation,sequence+1,before,code,reason,actor.delegate?.email ?? actor.email,actor.delegate ? actor.email : null,at),
    ...(adjustment ? [db.prepare('INSERT INTO c_card_ledger_adjustments(correction_id,purchase_id,sequence,replacement_account,posted_on,posted_at) VALUES(?,?,?,?,?,?)')
      .bind(correction,adjustment.purchase.id,adjustment.sequence,adjustment.replacement,adjustment.postedOn,at)] : []),
    db.prepare('UPDATE c_claims SET version=version+1,updated_at=? WHERE id=?').bind(at,id),
    event(db,actor,'expense-account-code-corrected',{claim:id},{correction,revision:claim.revision,item:item.id,allocation:b.allocation,sequence:sequence+1,before,after:code,reason,
      ...(adjustment ? { postedOn: adjustment.postedOn, purchase: adjustment.purchase.id, channel: 'app' } : {})}),
  ]);
  return loadClaim(db,id);
}

/** Claim version fences selection before it is frozen with the batch. */
export async function selectBatchCoding(db: D1Database, batch: string, claims: Claim[]) {
  const writes: D1PreparedStatement[] = [];
  for (const claim of claims) {
    const audit = (await db.prepare("SELECT seq,detail FROM c_events WHERE claim_id=? AND action IN ('account-code-corrected','expense-account-code-corrected') ORDER BY seq").bind(claim.id).all<Data>()).results;
    const rows = await correctionsFor(db,claim.id), legacy = (await db.prepare('SELECT * FROM c_account_corrections WHERE claim_id=? AND revision=? ORDER BY sequence').bind(claim.id,claim.revision).all<Data>()).results, snapshot = await db.prepare('SELECT snapshot FROM c_revisions WHERE claim_id=? AND revision=?').bind(claim.id,claim.revision).first<{snapshot:string}>();
    for (const item of JSON.parse(snapshot!.snapshot).items) for (const [allocation,part] of item.allocations.entries()) {
      const correction = rows.filter(c=>c.revision===claim.revision&&c.item_id===item.id&&c.allocation===allocation).at(-1);
      const prior = legacy.filter(c=>c.item_id===item.id&&c.allocation_position===part.position).at(-1);
      const order = (id: string) => audit.find(e=>JSON.parse(e.detail).correction===id)?.seq ?? 0;
      const selected = correction && (!prior || order(correction.id)>order(prior.id)) ? correction : null;
      writes.push(db.prepare('INSERT INTO c_coding_batch_selections(batch_id,claim_id,revision,item_id,allocation,correction_id,account_code) VALUES(?,?,?,?,?,?,?)').bind(batch,claim.id,claim.revision,item.id,allocation,selected?.id??null,selected?.after_code??prior?.after_account??part.account_code));
    }
  }
  return writes;
}
