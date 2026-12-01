CREATE TABLE c_pantry_connection (
  id INTEGER PRIMARY KEY CHECK(id=1),
  origin TEXT NOT NULL,
  token_sealed TEXT,
  version INTEGER NOT NULL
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
  version INTEGER NOT NULL
);
