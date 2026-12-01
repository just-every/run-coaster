import { uid, type Data } from './types';

/** Move live items, company-card claim links and receipt evidence while preserving earlier revisions. */
export function moveItems(db: D1Database, items: Data[], from: string, to: string, position?: number) {
  return items.flatMap((item, index) => {
    const writes = [db.prepare('UPDATE c_items SET claim_id=?,position=COALESCE(?,position) WHERE id=? AND claim_id=?')
      .bind(to, position === undefined ? null : position + index, item.id, from)];
    if (item.card_charge_id) {
      writes.push(db.prepare("UPDATE c_card_charges SET claim_id=? WHERE id=? AND liability='company' AND claim_id IS NOT ?").bind(to, item.card_charge_id, to));
    }
    if (!item.receipt_id) return writes;
    const copy = uid();
    return [
      ...writes,
      db.prepare(`INSERT INTO c_receipts(id,claim_id,owner_email,name,media_type,size,sha256,bytes,source,uploaded_by,uploaded_at,capture_receipt_id,card_match_basis,card_match_item_id)
        SELECT ?,?,owner_email,name,media_type,size,sha256,bytes,source,uploaded_by,uploaded_at,capture_receipt_id,card_match_basis,
          CASE WHEN card_match_basis IS NOT NULL THEN ? END FROM c_receipts WHERE id=?`).bind(copy, to, item.id, item.receipt_id),
      db.prepare('UPDATE c_items SET receipt_id=? WHERE id=?').bind(copy, item.id),
    ];
  });
}
