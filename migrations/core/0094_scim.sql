-- Provisioner credentials and native account mappings are installation-local.
-- The roster and numbered audit lines travel in the regular Coaster archive.
CREATE TABLE c_scim_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token_hash TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL REFERENCES oa_operators(id) ON DELETE CASCADE
);

CREATE TABLE c_scim_users (
  operator_id TEXT PRIMARY KEY REFERENCES oa_operators(id) ON DELETE CASCADE,
  external_id TEXT UNIQUE
);
