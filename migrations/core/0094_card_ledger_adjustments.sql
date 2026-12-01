-- A correction adds one inseparable reversal and replacement to a closed purchase.
-- The original entry supplies the amount and liability account for both legs.
CREATE TABLE c_card_ledger_adjustments (
  correction_id TEXT PRIMARY KEY NOT NULL,
  purchase_id TEXT NOT NULL REFERENCES c_card_ledger(id),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  replacement_account TEXT NOT NULL CHECK (length(replacement_account) > 0),
  posted_on TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  UNIQUE (purchase_id, sequence)
);
CREATE INDEX c_card_ledger_purchase_ref ON c_card_ledger(ref, seq) WHERE kind='purchase';
CREATE TRIGGER c_card_ledger_adjustments_permanent BEFORE UPDATE ON c_card_ledger_adjustments
  BEGIN SELECT RAISE(ABORT, 'a card ledger adjustment is permanent'); END;
CREATE TRIGGER c_card_ledger_adjustments_no_delete BEFORE DELETE ON c_card_ledger_adjustments
  BEGIN SELECT RAISE(ABORT, 'a card ledger adjustment is permanent'); END;

CREATE VIEW c_card_ledger_adjustment_entries AS
SELECT j.correction_id, j.purchase_id, l.statement_id, l.card_id, j.sequence, l.ref,
       j.posted_on, j.posted_at, l.amount_minor, 'reversal' AS kind,
       l.credit_account AS debit_account, COALESCE(prior.replacement_account,l.debit_account) AS credit_account
FROM c_card_ledger_adjustments j JOIN c_card_ledger l ON l.id=j.purchase_id
LEFT JOIN c_card_ledger_adjustments prior ON prior.purchase_id=j.purchase_id AND prior.sequence=j.sequence-1
UNION ALL
SELECT j.correction_id, j.purchase_id, l.statement_id, l.card_id, j.sequence, l.ref,
       j.posted_on, j.posted_at, l.amount_minor, 'replacement',
       j.replacement_account, l.credit_account
FROM c_card_ledger_adjustments j JOIN c_card_ledger l ON l.id=j.purchase_id;
