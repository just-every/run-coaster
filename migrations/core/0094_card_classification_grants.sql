-- Both consent and withdrawal are numbered, portable history. A new grant gets
-- its own ID, so a delayed revocation cannot end a later grant.
CREATE INDEX c_classification_grant_holder ON c_events(actor_email)
 WHERE action='card-classification-granted';
CREATE UNIQUE INDEX c_classification_revoked_grant ON c_events(json_extract(detail,'$.grant'))
 WHERE action='card-classification-revoked';
CREATE VIEW c_live_classification_grants AS
 SELECT json_extract(e.detail,'$.grant') AS id, e.actor_email AS holder,
        json_extract(e.detail,'$.delegate') AS delegate, json_extract(e.detail,'$.program') AS program
 FROM c_events e
 WHERE e.action='card-classification-granted' AND NOT EXISTS (
   SELECT 1 FROM c_events r WHERE r.action='card-classification-revoked'
     AND json_extract(r.detail,'$.grant')=json_extract(e.detail,'$.grant')
 );
