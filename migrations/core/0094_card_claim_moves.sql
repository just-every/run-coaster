-- Receipt aliases carried to a different claim retain the item identity of the original match.
ALTER TABLE c_receipts ADD COLUMN card_match_item_id TEXT
  CHECK(card_match_item_id IS NULL OR (capture_receipt_id IS NOT NULL AND card_match_basis IS NOT NULL));
CREATE TRIGGER c_receipts_match_item_keep BEFORE UPDATE OF card_match_item_id ON c_receipts
  BEGIN SELECT RAISE(ABORT, 'a receipt keeps its matched expense'); END;

-- A posted company's charge may follow its live item to another editable claim of the same employee.
DROP TRIGGER c_card_charges_immutable;
CREATE TRIGGER c_card_charges_immutable BEFORE UPDATE ON c_card_charges WHEN NOT EXISTS(SELECT 1 FROM c_erasing) AND NOT (
  NEW.id IS OLD.id AND NEW.file_id IS OLD.file_id AND NEW.card_id IS OLD.card_id AND NEW.transaction_key IS OLD.transaction_key AND NEW.posted_on IS OLD.posted_on
  AND NEW.transaction_on IS OLD.transaction_on AND NEW.descriptor IS OLD.descriptor AND NEW.memo IS OLD.memo AND NEW.amount_minor IS OLD.amount_minor AND NEW.currency IS OLD.currency
  AND NEW.original_minor IS OLD.original_minor AND NEW.original_currency IS OLD.original_currency AND NEW.item_id IS OLD.item_id AND NEW.category_id IS OLD.category_id AND NEW.created_at IS OLD.created_at
  AND (
    EXISTS(SELECT 1 FROM c_card_handoffs h WHERE h.charge_id=OLD.id AND h.from_email=OLD.employee_email AND h.to_email=NEW.employee_email AND h.from_claim=OLD.claim_id AND h.to_claim=NEW.claim_id)
    OR (OLD.liability='company' AND NEW.employee_email IS OLD.employee_email AND EXISTS(
      SELECT 1 FROM c_items i JOIN c_claims c ON c.id=i.claim_id
      WHERE i.id=OLD.item_id AND i.card_charge_id=OLD.id AND c.id=NEW.claim_id
        AND c.employee_email=OLD.employee_email AND c.currency=OLD.currency AND c.status IN ('draft','returned')
    ))
  ))
  BEGIN SELECT RAISE(ABORT, 'statement facts are immutable'); END;
