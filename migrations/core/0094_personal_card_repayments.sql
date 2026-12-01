-- Keep the company's receivable with the source charge, even when a claim expires.
CREATE TABLE c_card_personal_charges (
  charge_id TEXT NOT NULL PRIMARY KEY REFERENCES c_card_charges(id)
);

-- Personal applies to both liabilities, but only a sourced card charge can be
-- personal and only an editable claim can change its classification.
DROP TRIGGER c_item_liability_insert;
CREATE TRIGGER c_item_liability_insert BEFORE INSERT ON c_items WHEN
  (NEW.card_charge_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM c_card_charges ch WHERE ch.id=NEW.card_charge_id AND ch.liability=NEW.card_liability))
  OR (NEW.card_personal=1 AND NEW.card_charge_id IS NULL)
  BEGIN SELECT RAISE(ABORT, 'card liability must match its immutable charge'); END;
DROP TRIGGER c_item_liability_update;
CREATE TRIGGER c_item_liability_update BEFORE UPDATE OF card_liability,card_personal ON c_items WHEN
  NEW.card_liability IS NOT OLD.card_liability OR
  (NEW.card_personal IS NOT OLD.card_personal AND (
    OLD.card_charge_id IS NULL OR NOT EXISTS(SELECT 1 FROM c_claims c WHERE c.id=OLD.claim_id AND c.status IN ('draft','returned'))
    OR (OLD.card_liability='company' AND NEW.card_personal <> EXISTS(SELECT 1 FROM c_card_personal_charges p WHERE p.charge_id=OLD.card_charge_id))
  ))
  BEGIN SELECT RAISE(ABORT, 'submitted card classification is frozen'); END;

-- An unpaid row reserves part of a charge in a batch. Paid rows remain as
-- financial evidence even if retention removes the reimbursement claim or batch.
CREATE TABLE c_card_repayments (
  charge_id TEXT NOT NULL REFERENCES c_card_personal_charges(charge_id),
  batch_id TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  paid_on TEXT,
  PRIMARY KEY (charge_id, batch_id, claim_id)
);
CREATE INDEX c_card_repayments_batch ON c_card_repayments(batch_id, claim_id);

CREATE TRIGGER c_card_repayments_settle_only BEFORE UPDATE ON c_card_repayments
  WHEN OLD.paid_on IS NOT NULL OR NEW.paid_on IS NULL OR NEW.charge_id <> OLD.charge_id
    OR NEW.batch_id <> OLD.batch_id OR NEW.claim_id <> OLD.claim_id OR NEW.amount_minor <> OLD.amount_minor
  BEGIN SELECT RAISE(ABORT, 'card repayment settlement is permanent'); END;
CREATE TRIGGER c_card_repayments_no_paid_delete BEFORE DELETE ON c_card_repayments
  WHEN OLD.paid_on IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'card repayment settlement is permanent'); END;
