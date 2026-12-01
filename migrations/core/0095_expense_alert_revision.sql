-- A submission alert belongs to one immutable claim revision, even when the
-- same reviewer receives the claim again after a retraction.
ALTER TABLE c_expense_alerts ADD COLUMN claim_revision INTEGER CHECK(claim_revision > 0);

UPDATE c_expense_alerts
SET claim_revision = (
  SELECT MAX(r.revision) FROM c_revisions r
  WHERE r.claim_id = c_expense_alerts.claim_id AND r.submitted_at <= c_expense_alerts.created_at
)
WHERE kind = 'submitted';
