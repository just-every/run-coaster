CREATE TABLE c_gauge_handoffs (
  item_id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL REFERENCES c_claims(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  destination_hash TEXT NOT NULL,
  project_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','failed','sent')),
  attempt INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL,
  remote_id TEXT,
  error TEXT
);
CREATE INDEX c_gauge_handoffs_claim ON c_gauge_handoffs(claim_id);
