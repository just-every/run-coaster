import { receiptTransfer, chargeEvidenceForReceipt, prepareInboxExpense } from '../coding/automatic/transfer';
import { all, authority, commit } from '../session';
import { claimState, claimTotal, loadClaim, claimItems, insertClaim, insertItem } from '../claims';
import { requestFields } from '../coding/automatic/intake';
import { humanObservation } from '../coding/automatic/storage';
import { checkedCoding } from '../coding/validation';
import { categories, pricedItem } from '../items';
import { linkableRequest } from '../requests';
import { requireBusiness } from '../settings';
import { requireThat, uid, type Actor, type Data } from '../types';
import { openOriginal, terminal } from './lifecycle';
import { event, ruleEvent } from '../events';
import { matchRule, privateMatchLine } from './card-matching';
import { listInbox } from './inbox';

/** The current association is the expense, never a mutable pointer on the original. */
export const attachedSql = `SELECT i.id AS itemId,c.id AS claimId,c.version,c.status,c.title AS claimTitle,i.merchant
 FROM c_items i JOIN c_receipts a ON a.id=i.receipt_id JOIN c_claims c ON c.id=i.claim_id WHERE a.capture_receipt_id=?`;

const EDITABLE = ['draft', 'returned'];
const cashDraftClaim = `FROM c_capture_cash_drafts d JOIN c_claims c ON c.id=d.claim_id
 WHERE d.receipt_id=? AND c.employee_email=? AND c.status='draft'`;

function receiptAlias(db: D1Database, id: string, claimId: string, alias: string) {
  return db.prepare(`INSERT INTO c_receipts(id,claim_id,owner_email,name,media_type,size,sha256,bytes,source,uploaded_by,uploaded_at,capture_receipt_id)
    SELECT ?,?,owner_email,name,media_type,size,sha256,X'',source,uploaded_by,uploaded_at,id FROM c_capture_receipts WHERE id=?`).bind(alias,claimId,id);
}

function attachmentLine(db: D1Database, actor: Actor, id: string, sequence: number, at: string, claimId: string, itemId: string, detach = false) {
  return db.prepare(`INSERT INTO c_capture_lifecycle(receipt_id,sequence,kind,reason,claim_id,item_id,at,actor_email,on_behalf_of,channel) VALUES(?,?,?,'',?,?,?,?,?,'app')`)
    .bind(id,sequence+1,detach?'detached':'attached',claimId,itemId,at,actor.delegate?.email??actor.email,actor.delegate?actor.email:null);
}

/** Save the expense and attach the stored original together, including when opening a new draft. */
export async function createExpenseFromReceipt(db: D1Database, actor: Actor, id: string, b: Data) {
  const { sequence, at } = await terminal(db, actor, id, b, ['expectedSequence', 'date', 'merchant', 'amount', 'category', 'currency', 'manualRate', 'salesTax', 'request', 'coding']);
  requireThat(!await db.prepare(attachedSql).bind(id).first(), 'This receipt is already attached to an expense; reload the inbox', 409);
  requireThat(typeof b.category === 'string' && b.category, 'Choose an expense category');
  const draft = await db.prepare(`SELECT c.id, c.version ${cashDraftClaim}`).bind(id, actor.email).first<{ id: string; version: number }>();
  const claimId = draft?.id ?? uid(), itemId = uid(), alias = uid();
  const title = 'Receipt expense', business = await requireBusiness(db);
  const input = { ...b, kind: 'receipt' };
  const target = { kind: 'item' as const, id: itemId, employee: actor.email, claim: claimId, merchant: b.merchant };
  const automatic = await prepareInboxExpense(db, target, id, input);
  const request = await linkableRequest(db, actor.email, b.request);
  const priced = await pricedItem(automatic.input, business, await categories(db));
  const coding = await checkedCoding(db, [{ ...priced, request_id: request }]);
  const item = coding.items[0];
  const count = draft ? await db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(position),-1) AS last FROM c_items WHERE claim_id=?')
    .bind(claimId).first<{ n: number; last: number }>() : null;
  requireThat((count?.n ?? 0) < 100, 'A claim holds at most 100 expenses');
  const position = (count?.last ?? -1) + 1;

  await commit(db, all(authority(actor, 'employee'), openOriginal(actor, id, sequence, at),
    { sql: `NOT EXISTS(${attachedSql})`, params: [id] },
    { sql: `(SELECT c.id ${cashDraftClaim}) IS ?`, params: [id, actor.email, draft?.id ?? null] },
    { sql: 'EXISTS(SELECT 1 FROM c_business WHERE id=1 AND currency=?)', params: [business.currency] },
    ...(draft ? [claimState(claimId, draft.version, ['draft'])] : []),
    ...(request ? [{ sql: "EXISTS(SELECT 1 FROM c_requests WHERE id=? AND employee_email=? AND status='approved')", params: [request, actor.email] }] : []),
    ...automatic.guards, coding.guard), [
    ...(!draft ? [insertClaim(db, claimId, actor.email, title, business.currency, null), event(db, actor, 'claim-created', { claim: claimId }, { title })] : []),
    receiptAlias(db, id, claimId, alias),
    ...insertItem(db, claimId, itemId, position, item, alias),
    ...automatic.writes,
    ...humanObservation(db, target, requestFields(input), item.spent_on),
    attachmentLine(db, actor, id, sequence, at, claimId, itemId),
    claimTotal(db, claimId),
    event(db, actor, 'expense-added', { claim: claimId }, { item: itemId }),
  ]);
  return loadClaim(db, claimId);
}

export async function changeAttachment(db: D1Database, actor: Actor, id: string, b: Data, detach: boolean) {
  const { sequence, at } = await terminal(db, actor, id, b, ['expectedSequence','claimId','itemId','version']);
  const claim = await loadClaim(db, b.claimId);
  requireThat(claim.employee_email === actor.email, 'Claim not found', 404);
  requireThat(EDITABLE.includes(claim.status) && b.version === claim.version, 'Reload an editable draft or returned claim', 409);
  requireThat(typeof b.itemId === 'string', 'Choose an expense');
  const item = await db.prepare('SELECT id,kind,receipt_id,card_charge_id FROM c_items WHERE id=? AND claim_id=?').bind(b.itemId,claim.id).first<{ id: string; kind: string; receipt_id: string | null; card_charge_id: string | null }>();
  requireThat(item, 'Expense not found', 404);
  requireThat(item.kind === 'receipt', 'Choose a purchase expense');
  const current = await db.prepare(attachedSql).bind(id).first<{ itemId: string; claimId: string }>();
  requireThat(detach ? current?.itemId === item.id && current.claimId === claim.id : !current && !item.receipt_id,
    detach ? 'This original is not attached to that expense' : 'Detach the existing receipt before attaching another', 409);
  const alias = uid();
  const statements: D1PreparedStatement[] = detach ? [] : [receiptAlias(db,id,claim.id,alias)];
  statements.push(db.prepare('UPDATE c_items SET receipt_id=?,receipt_resolution=NULL WHERE id=? AND claim_id=?').bind(detach ? null : alias,item.id,claim.id),
    attachmentLine(db,actor,id,sequence,at,claim.id,item.id,detach),claimTotal(db,claim.id));
  if (item.card_charge_id) {
    const evidence = detach ? await db.prepare('SELECT card_match_basis FROM c_receipts WHERE id=?').bind(item.receipt_id).first<{card_match_basis:string|null}>() : null;
    const version = evidence?.card_match_basis ? JSON.parse(evidence.card_match_basis).ruleVersion : (await matchRule(db))!.version;
    statements.push(ruleEvent(db, actor.delegate?.email??actor.email, detach ? 'card-charge-unmatched' : 'card-charge-matched', {claim:claim.id}, {charge:item.card_charge_id,ruleVersion:version}));
    if (detach) statements.push(
      db.prepare('INSERT OR IGNORE INTO c_card_match_rejections(receipt_id,charge_id,transaction_key,sequence) SELECT ?,id,transaction_key,? FROM c_card_charges WHERE id=?').bind(id,sequence+1,item.card_charge_id),
      privateMatchLine(db,id,sequence+2,'match-withdrawn',actor.delegate?.email??actor.email,actor.delegate?actor.email:null),
    );
  }
  const fullItem=!detach?(await claimItems(db,claim.id)).find(i=>i.id===item.id):null;
  const evidence=fullItem?.card_charge_id?await chargeEvidenceForReceipt(db,id,item.id):{writes:[],guards:[]};
  statements.push(...evidence.writes);
  const coding=fullItem?await receiptTransfer(db,fullItem,id,actor.delegate?.email??actor.email):{writes:[],guards:[]};
  statements.push(...coding.writes);
  const association = detach ? {sql:`EXISTS(SELECT 1 FROM c_items i JOIN c_receipts a ON a.id=i.receipt_id WHERE i.id=? AND i.claim_id=? AND a.capture_receipt_id=?)`,params:[item.id,claim.id,id]}
    : {sql:`EXISTS(SELECT 1 FROM c_items WHERE id=? AND claim_id=? AND kind='receipt' AND receipt_id IS NULL) AND NOT EXISTS(${attachedSql})`,params:[item.id,claim.id,id]};
  await commit(db,all(authority(actor,'employee'),openOriginal(actor,id,sequence,at),...evidence.guards,...coding.guards,claimState(claim.id,claim.version,EDITABLE),association),statements);
  return {receipt:(await listInbox(db,actor)).receipts.find(r=>r.id===id),claim:await loadClaim(db,claim.id)};
}
