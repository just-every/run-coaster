-- A NULL entity is the original business, including all claims and batches made before this migration.
-- Additional entities use the installation's currency.
CREATE TABLE c_legal_entities (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE
);

CREATE TABLE c_legal_entity_members (
  entity_id TEXT NOT NULL REFERENCES c_legal_entities(id),
  employee_email TEXT NOT NULL REFERENCES c_members(email) ON DELETE CASCADE,
  PRIMARY KEY (entity_id, employee_email)
);
CREATE INDEX c_legal_entity_members_employee ON c_legal_entity_members(employee_email);

ALTER TABLE c_claims ADD COLUMN entity_id TEXT REFERENCES c_legal_entities(id);
ALTER TABLE c_batches ADD COLUMN entity_id TEXT REFERENCES c_legal_entities(id);
