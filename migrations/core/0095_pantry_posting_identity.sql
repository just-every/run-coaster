ALTER TABLE c_pantry_connection ADD COLUMN credential_hash TEXT;

-- Use the original credential for replay even after disconnect or restore.
UPDATE c_pantry_connection SET credential_hash=(
  SELECT MIN(credential_hash) FROM c_pantry_postings
  HAVING COUNT(DISTINCT credential_hash)=1
) WHERE id=1;

ALTER TABLE c_pantry_postings RENAME TO c_pantry_postings_legacy;
CREATE TABLE c_pantry_postings (
  charge_id TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  receipt_id TEXT,
  origin TEXT NOT NULL,
  credential_hash TEXT,
  journal_body TEXT,
  journal_id TEXT,
  document_id TEXT,
  posted_at TEXT,
  last_error TEXT,
  attempted_at TEXT NOT NULL,
  version INTEGER NOT NULL,
  legacy_key INTEGER NOT NULL DEFAULT 0 CHECK(legacy_key IN (0,1)),
  unapproved_at TEXT,
  reversal_id TEXT,
  PRIMARY KEY(charge_id,claim_id,revision),
  CHECK((journal_body IS NULL AND credential_hash IS NULL AND receipt_id IS NULL)
     OR (journal_body IS NOT NULL AND credential_hash IS NOT NULL AND receipt_id IS NOT NULL)),
  CHECK(document_id IS NULL OR journal_id IS NOT NULL),
  CHECK((posted_at IS NULL)=(document_id IS NULL)),
  CHECK(reversal_id IS NULL OR (journal_id IS NOT NULL AND unapproved_at IS NOT NULL))
);
INSERT INTO c_pantry_postings (charge_id,claim_id,revision,receipt_id,origin,credential_hash,journal_body,
  journal_id,document_id,posted_at,last_error,attempted_at,version,legacy_key,unapproved_at)
SELECT p.charge_id,p.claim_id,p.revision,p.receipt_id,p.origin,p.credential_hash,p.journal_body,
  p.journal_id,p.document_id,p.posted_at,p.last_error,p.attempted_at,p.version,p.journal_body IS NOT NULL,
  (SELECT MAX(e.at) FROM c_events e WHERE e.claim_id=p.claim_id AND e.action='claim-unapproved'
    AND json_extract(e.detail,'$.revision')=p.revision)
FROM c_pantry_postings_legacy p;
DROP TABLE c_pantry_postings_legacy;

CREATE INDEX c_pantry_postings_approval ON c_pantry_postings(claim_id,revision);
