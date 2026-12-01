import type { Bindings } from '../auth.server';
import { claimState, claimTotal, loadClaim } from './claims';
import { event } from './events';
import { deliverInvoice, purseConnection } from './purse-transport';
import { claimReceiptBytes } from './receipts/claim-storage';
import { all, authority, commit, need, sha256Hex, type Sql } from './session';
import { now, requireThat, uid, type Actor, type Data } from './types';

type Delivery = { item_id: string; claim_id: string; receipt_id: string; sha256: string; merchant: string; amount_minor: number;
  destination_hash: string; delivery_id: string; attempt: number; status: 'sending' | 'retry' | 'sent'; purse_id: string | null; purse_link: string | null };

/** No other non-draft, unrejected claim holds this original, and no reimbursement batch has reserved it. */
const notReimbursable = `NOT EXISTS(SELECT 1 FROM c_items i JOIN c_receipts r ON r.id=i.receipt_id JOIN c_claims c ON c.id=i.claim_id
    WHERE r.sha256=? AND i.claim_id<>? AND c.status NOT IN ('draft','rejected'))
  AND NOT EXISTS(SELECT 1 FROM c_reimbursement_keys WHERE key=?)`;

export async function purseHandoffs(db: D1Database, claimId: string) {
  const { results } = await db.prepare('SELECT item_id,merchant,amount_minor,status,purse_id,purse_link FROM c_purse_handoffs WHERE claim_id=? ORDER BY rowid')
    .bind(claimId).all<Pick<Delivery, 'item_id' | 'merchant' | 'amount_minor' | 'status' | 'purse_id' | 'purse_link'>>();
  return results;
}

export async function sendToPurse(env: Bindings, actor: Actor, claimId: string, itemId: string, b: Data) {
  const db = env.DB;
  need(actor, 'employee');
  requireThat(actor.kind === 'person' && !actor.delegate && !actor.publicCredential, 'Use your own native session to send an invoice', 403);
  let claim = await loadClaim(db, claimId);
  requireThat(claim.employee_email === actor.email, 'Only the employee who owns this claim can send an invoice', 403);
  const previous = await db.prepare('SELECT * FROM c_purse_handoffs WHERE item_id=? AND claim_id=?').bind(itemId, claimId).first<Delivery>();
  if (previous?.status === 'sent') return { status: 'sent', link: previous.purse_link, claim };
  requireThat(claim.status === 'draft' && claim.version === b.version, 'Reload the draft claim before sending to Purse', 409);

  const receipt = await db.prepare(`SELECT r.*,i.merchant,i.amount_minor FROM c_items i
    JOIN c_receipts r ON r.id=i.receipt_id AND r.claim_id=i.claim_id AND r.owner_email=?
    WHERE i.id=? AND i.claim_id=? AND i.kind='receipt' AND i.card_charge_id IS NULL`)
    .bind(actor.email, itemId, claimId).first<Data & { name: string; media_type: string; sha256: string }>();
  requireThat(receipt, 'Choose a draft purchase with an original attachment', 409);
  const connection = purseConnection(env);
  const destination = await sha256Hex(JSON.stringify([connection.url.href, connection.recipient, connection.sender]));
  requireThat(!previous || previous.destination_hash === destination, 'Retry requires the original Purse inbox connection', 409);
  const bytes = await claimReceiptBytes(db, receipt, env.COASTER_RECEIPTS);
  requireThat(bytes.length === receipt.size && await sha256Hex(bytes) === receipt.sha256, 'The original failed its integrity check', 409);

  const auth = authority(actor, 'employee'), deliveryId = previous?.delivery_id ?? uid();
  const current = (attempt: number): Sql => ({
    sql: "EXISTS(SELECT 1 FROM c_purse_handoffs WHERE item_id=? AND claim_id=? AND attempt=? AND status<>'sent')",
    params: [itemId, claimId, attempt],
  });
  const attempt = (previous?.attempt ?? 0) + 1;
  const reservation = previous
    ? db.prepare("UPDATE c_purse_handoffs SET attempt=?,status='sending' WHERE item_id=?").bind(attempt, itemId)
    : db.prepare(`INSERT INTO c_purse_handoffs(item_id,claim_id,receipt_id,sha256,merchant,amount_minor,destination_hash,delivery_id,attempt,status)
      VALUES(?,?,?,?,?,?,?,?,?,'sending')`).bind(itemId, claimId, receipt.id, receipt.sha256, receipt.merchant, receipt.amount_minor, destination, deliveryId, attempt);
  // The same original on another claim that can be or has been reimbursed must not also become a Purse payable.
  const unpaid: Sql = { sql: notReimbursable, params: [receipt.sha256, claimId, 'receipt:' + receipt.sha256] };
  const available = previous ? all(current(previous.attempt), unpaid) : all({
    sql: 'NOT EXISTS(SELECT 1 FROM c_purse_handoffs WHERE item_id=? OR sha256=?)', params: [itemId, receipt.sha256],
  }, unpaid);
  if (!previous) requireThat(!await db.prepare('SELECT 1 FROM c_purse_handoffs WHERE sha256=?').bind(receipt.sha256).first(), 'This original already has a Purse handoff', 409);
  requireThat(await db.prepare(`SELECT ${notReimbursable} AS ok`).bind(...unpaid.params).first<number>('ok'),
    'This original is on another expense claim for reimbursement; it cannot also be sent to Purse', 409);
  requireThat(!previous || previous.receipt_id === receipt.id, 'The original attachment changed', 409);
  await commit(db, all(auth, claimState(claimId, claim.version, ['draft']), available), [reservation, claimTotal(db, claimId)]);

  // A lost response or stale local commit can be retried with precisely the same delivery.
  const ack = await deliverInvoice(connection, deliveryId, receipt, bytes).catch(() => null);
  claim = await loadClaim(db, claimId);
  const condition = all(auth, claimState(claimId, claim.version, ['draft']), current(attempt));
  const outcome = { item: itemId, merchant: receipt.merchant, amountMinor: receipt.amount_minor };
  if (!ack) {
    await commit(db, condition, [
      db.prepare("UPDATE c_purse_handoffs SET status='retry' WHERE item_id=?").bind(itemId),
      claimTotal(db, claimId), event(db, actor, 'purse-delivery-failed', { claim: claimId }, outcome),
    ]);
    return { status: 'retry', claim: await loadClaim(db, claimId) };
  }

  const writes = [db.prepare("UPDATE c_purse_handoffs SET status='sent',purse_id=?,purse_link=? WHERE item_id=?").bind(ack.id, ack.link, itemId)];
  if (receipt.capture_receipt_id) {
    // Keep the existing inbox original and append the native detachment before removing the expense.
    writes.push(db.prepare('UPDATE c_items SET receipt_id=NULL WHERE id=?').bind(itemId),
      db.prepare(`INSERT INTO c_capture_lifecycle(receipt_id,sequence,kind,reason,claim_id,item_id,at,actor_email,channel)
        SELECT ?,COALESCE(MAX(sequence),0)+1,'detached','',?,?,?,?,'app' FROM c_capture_lifecycle WHERE receipt_id=?`)
        .bind(receipt.capture_receipt_id, claimId, itemId, now(), actor.email, receipt.capture_receipt_id));
  }
  writes.push(db.prepare("DELETE FROM c_auto_coding_contexts WHERE target_kind='item' AND target_id=?").bind(itemId),
    db.prepare('DELETE FROM c_items WHERE id=? AND claim_id=?').bind(itemId, claimId),
    claimTotal(db, claimId), event(db, actor, 'purse-invoice-sent', { claim: claimId }, { ...outcome, purseId: ack.id, sha256: receipt.sha256 }));
  await commit(db, condition, writes);
  return { status: 'sent', link: ack.link, claim: await loadClaim(db, claimId) };
}
