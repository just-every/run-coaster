CREATE TABLE c_purse_handoffs (
  item_id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL REFERENCES c_claims(id) ON DELETE CASCADE,
  receipt_id TEXT NOT NULL,
  sha256 TEXT NOT NULL UNIQUE CHECK(length(sha256)=64),
  merchant TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0),
  destination_hash TEXT NOT NULL CHECK(length(destination_hash)=64),
  delivery_id TEXT NOT NULL UNIQUE,
  attempt INTEGER NOT NULL CHECK(attempt>0),
  status TEXT NOT NULL CHECK(status IN ('sending','retry','sent')),
  purse_id TEXT,
  purse_link TEXT,
  CHECK((status='sent')=(purse_id IS NOT NULL AND purse_link IS NOT NULL))
);
CREATE INDEX c_purse_handoffs_claim ON c_purse_handoffs(claim_id);

-- An ambiguous response must never let the same line enter approval or move to
-- another claim. The sender resolves the reservation before removing the line.
CREATE TRIGGER c_purse_keep_item BEFORE DELETE ON c_items
WHEN EXISTS(SELECT 1 FROM c_purse_handoffs WHERE item_id=OLD.id AND status<>'sent')
BEGIN SELECT RAISE(ABORT,'purse_handoff_unresolved'); END;

CREATE TRIGGER c_purse_keep_item_attachment BEFORE UPDATE OF claim_id,receipt_id ON c_items
WHEN (OLD.claim_id IS NOT NEW.claim_id OR OLD.receipt_id IS NOT NEW.receipt_id)
 AND EXISTS(SELECT 1 FROM c_purse_handoffs WHERE item_id=OLD.id AND status<>'sent')
BEGIN SELECT RAISE(ABORT,'purse_handoff_unresolved'); END;

CREATE TRIGGER c_purse_keep_claim_draft BEFORE UPDATE OF status ON c_claims
WHEN OLD.status='draft' AND NEW.status<>'draft'
 AND EXISTS(SELECT 1 FROM c_purse_handoffs WHERE claim_id=OLD.id AND status<>'sent')
BEGIN SELECT RAISE(ABORT,'purse_handoff_unresolved'); END;

CREATE TRIGGER c_purse_keep_receipt_from_reimbursement BEFORE UPDATE OF status ON c_claims
WHEN NEW.status IN ('submitted','approved') AND OLD.status IN ('draft','returned') AND EXISTS(
  SELECT 1 FROM c_items i JOIN c_receipts r ON r.id=i.receipt_id
  JOIN c_purse_handoffs h ON h.sha256=r.sha256 AND h.item_id<>i.id WHERE i.claim_id=OLD.id
)
BEGIN SELECT RAISE(ABORT,'purse_receipt_reused'); END;
