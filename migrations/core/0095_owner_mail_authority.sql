-- Replay reservations shared with Base operator-auth.
CREATE TABLE IF NOT EXISTS oa_limits (
 key TEXT PRIMARY KEY, window INTEGER NOT NULL, count INTEGER NOT NULL
);
-- Written only when a verified sign-in commits for the claimed active owner.
CREATE TABLE IF NOT EXISTS oa_owner_mailboxes (
 operator_id TEXT PRIMARY KEY REFERENCES "oa_operators"(id) ON DELETE CASCADE,
 operator_version INTEGER NOT NULL, email TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS oa_owner_mailbox_address_changed AFTER UPDATE OF email ON "oa_operators"
 WHEN NEW.email IS NOT OLD.email
 BEGIN DELETE FROM oa_owner_mailboxes WHERE operator_id=NEW.id; END;
CREATE VIEW IF NOT EXISTS oa_mail_proof_owner AS
 SELECT o.id,o.version,o.email FROM oa_bootstrap b JOIN oa_operators o ON o.id=b.claim_id
 WHERE o.role='owner' AND o.status='active';
CREATE TABLE IF NOT EXISTS oc_idp_grants (
 issuer TEXT NOT NULL, client_id TEXT NOT NULL, jti TEXT NOT NULL, subject TEXT NOT NULL, sector_id TEXT NOT NULL,
 PRIMARY KEY(issuer,client_id), UNIQUE(issuer,jti)
);
-- Installation-local proof of the current owner mailbox. Never backfill
-- this table from a consumed claim or grant ledger. Apply after owner-mailboxes.
CREATE TABLE IF NOT EXISTS oa_local_mail_authority (
 operator_id TEXT PRIMARY KEY REFERENCES oa_owner_mailboxes(operator_id) ON DELETE CASCADE,
 operator_version INTEGER NOT NULL
);
