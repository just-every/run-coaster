-- Project only approval metadata. The native line supplies the stable ID and time.
CREATE VIEW c_agent_claim_approval_events AS
WITH approvals AS (
  SELECT id, seq, at, actor_email, claim_id, action,
    json_extract(detail, '$.revision') +
      CASE WHEN action = 'claim-unapproved' AND json_extract(detail, '$.to') = 'approver' THEN 1 ELSE 0 END AS revision,
    CASE action
      WHEN 'claim-submitted' THEN 'pending'
      WHEN 'claim-resubmitted' THEN 'pending'
      WHEN 'claim-unapproved' THEN CASE json_extract(detail, '$.to') WHEN 'approver' THEN 'pending' ELSE 'unapproved' END
      WHEN 'claim-retracted' THEN 'retracted'
      WHEN 'claim-step-approved' THEN 'approved'
      WHEN 'claim-approved' THEN 'approved'
      WHEN 'hold-released' THEN 'approved'
      WHEN 'claim-returned' THEN 'returned'
      WHEN 'claim-rejected' THEN 'rejected'
    END AS disposition,
    json_extract(detail, '$.automaticallyApproved') AS automatic
  FROM c_events
  WHERE claim_id IS NOT NULL
    AND action IN ('claim-submitted', 'claim-resubmitted', 'claim-unapproved', 'claim-retracted',
      'claim-step-approved', 'claim-approved', 'hold-released', 'claim-returned', 'claim-rejected')
    AND CASE WHEN json_valid(detail) THEN json_type(detail, '$.revision') END = 'integer'
)
SELECT a.id, a.seq, 'coaster://claims/' || a.claim_id AS uri,
  json_object(
    'id', a.id,
    'type', CASE a.disposition WHEN 'pending' THEN 'approval.pending' ELSE 'approval.decided' END,
    'uri', 'coaster://claims/' || a.claim_id,
    'at', a.at,
    'actor', json(CASE
      WHEN length(a.actor_email) = 22 AND a.actor_email GLOB 'former-member-*'
        AND substr(a.actor_email, 15) NOT GLOB '*[^0-9a-f]*'
      THEN json_object('kind', 'person', 'person',
        json_object('id', a.actor_email, 'name', 'Former member ' || substr(a.actor_email, 15)))
      WHEN m.member_id IS NOT NULL THEN json_object('kind', 'person', 'person', json_object('id', m.member_id, 'name', m.name))
      ELSE json_object('kind', 'business')
    END),
    'classes', json_array(json_object('class', 'standard')),
    'decision', json_object('revision', a.revision, 'disposition', a.disposition,
      'final', json(CASE WHEN a.disposition = 'pending' OR a.action = 'claim-step-approved' THEN 'false' ELSE 'true' END))
  ) AS event
FROM approvals a
LEFT JOIN c_members m ON m.email = a.actor_email
WHERE a.action NOT IN ('claim-submitted', 'claim-resubmitted') OR (a.automatic IS NULL AND NOT EXISTS (
    -- Older submissions predate the automatic-approval flag.
    SELECT 1 FROM c_decisions d WHERE d.claim_id = a.claim_id AND d.revision = a.revision AND d.decision = 'approved'
      AND (d.actor_email GLOB 'rule v[0-9]*' OR d.actor_email GLOB 'policy agent v[0-9]*')
  ));

INSERT INTO agent_door_events(id, uri, event)
SELECT id, uri, event FROM c_agent_claim_approval_events
WHERE NOT EXISTS (SELECT 1 FROM agent_door_events WHERE agent_door_events.id = c_agent_claim_approval_events.id)
ORDER BY seq;

-- Restore drops native table triggers while loading rows. Rebuild any missing
-- projections from older archives once all archived history is present.
CREATE TRIGGER c_agent_claim_approval_restore
AFTER UPDATE OF import_job ON rer_portability_state
WHEN OLD.import_job IS NOT NULL AND NEW.import_job IS NULL AND OLD.applying=1
BEGIN
  INSERT INTO agent_door_events(id, uri, event)
  SELECT id, uri, event FROM c_agent_claim_approval_events
  WHERE NOT EXISTS (SELECT 1 FROM agent_door_events WHERE agent_door_events.id = c_agent_claim_approval_events.id)
  ORDER BY seq;
END;

CREATE TRIGGER c_agent_claim_approval_event AFTER INSERT ON c_events
WHEN NEW.action IN ('claim-submitted', 'claim-resubmitted', 'claim-unapproved', 'claim-retracted',
  'claim-step-approved', 'claim-approved', 'hold-released', 'claim-returned', 'claim-rejected')
BEGIN
  INSERT INTO agent_door_events(id, uri, event)
  SELECT id, uri, event FROM c_agent_claim_approval_events WHERE id = NEW.id;
END;

-- Retention removes the event content but keeps existing cursors usable.
CREATE TRIGGER c_agent_claim_approval_expire AFTER DELETE ON c_events
BEGIN
  UPDATE agent_door_events SET uri = '', event = '{"tombstone":true}' WHERE id = OLD.id;
END;

-- Native erasure replaces the address before replacing the member row.
CREATE TRIGGER c_agent_claim_approval_erase AFTER UPDATE OF actor_email ON c_events
WHEN OLD.actor_email != NEW.actor_email
  AND length(NEW.actor_email) = 22 AND NEW.actor_email GLOB 'former-member-*'
  AND substr(NEW.actor_email, 15) NOT GLOB '*[^0-9a-f]*'
BEGIN
  UPDATE agent_door_events
  SET event = json_set(event, '$.actor', json_object('kind', 'person', 'person',
    json_object('id', NEW.actor_email, 'name', 'Former member ' || substr(NEW.actor_email, 15))))
  WHERE id = NEW.id;
END;
