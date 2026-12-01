CREATE TABLE c_pantry_connection (
  id INTEGER PRIMARY KEY CHECK(id=1),
  origin TEXT NOT NULL,
  currency TEXT NOT NULL,
  version INTEGER NOT NULL
);

-- Credentials stay with the installation. The connection identity, mappings and
-- posting progress remain available after an archive is restored.
CREATE TABLE c_pantry_credentials (
  id INTEGER PRIMARY KEY CHECK(id=1),
  token_sealed TEXT NOT NULL
);

CREATE TABLE c_pantry_mappings (
  kind TEXT NOT NULL CHECK(kind IN ('expense','card')),
  source TEXT NOT NULL,
  account_id TEXT NOT NULL,
  PRIMARY KEY(kind,source)
);

-- Charge IDs survive claim resubmission. Once reserved, the exact journal
-- request and its credential identity stay fixed through uncertain responses.
CREATE TABLE c_pantry_postings (
  charge_id TEXT PRIMARY KEY,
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
  CHECK((journal_body IS NULL AND credential_hash IS NULL AND receipt_id IS NULL)
     OR (journal_body IS NOT NULL AND credential_hash IS NOT NULL AND receipt_id IS NOT NULL)),
  CHECK(document_id IS NULL OR journal_id IS NOT NULL),
  CHECK((posted_at IS NULL)=(document_id IS NULL))
);
