import { uid, type Data } from './types';

/** Move live items and carry receipt evidence forward while preserving the source claim's receipts and revisions. */
export function moveItems(db: D1Database, items: Data[], from: string, to: string, position?: number) {
  return items.flatMap((item, index) => {
    const move = db.prepare('UPDATE c_items SET claim_id=?,position=COALESCE(?,position) WHERE id=? AND claim_id=?')
      .bind(to, position === undefined ? null : position + index, item.id, from);
    if (!item.receipt_id) return [move];
    const copy = uid();
    return [
      move,
      db.prepare(`INSERT INTO c_receipts(id,claim_id,owner_email,name,media_type,size,sha256,bytes,source,uploaded_by,uploaded_at,capture_receipt_id,card_match_basis,card_match_item_id)
        SELECT ?,?,owner_email,name,media_type,size,sha256,bytes,source,uploaded_by,uploaded_at,capture_receipt_id,card_match_basis,
          CASE WHEN card_match_basis IS NOT NULL THEN ? END FROM c_receipts WHERE id=?`).bind(copy, to, item.id, item.receipt_id),
      db.prepare('UPDATE c_items SET receipt_id=? WHERE id=?').bind(copy, item.id),
    ];
  });
}
