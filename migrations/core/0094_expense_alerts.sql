-- NOTIFY-001: settings belong to a member of this installation. A queued
-- alert is reserved by exactly one mail attempt before it leaves Coaster.
CREATE TABLE c_expense_alert_preferences (
  member_id TEXT PRIMARY KEY REFERENCES c_members(member_id),
  submissions TEXT NOT NULL CHECK(submissions IN ('off','immediate','digest')),
  decisions TEXT NOT NULL CHECK(decisions IN ('off','immediate','digest')),
  reminders TEXT NOT NULL CHECK(reminders IN ('immediate','digest')),
  timezone TEXT NOT NULL,
  quiet_from INTEGER NOT NULL CHECK(quiet_from BETWEEN 0 AND 23),
  quiet_until INTEGER NOT NULL CHECK(quiet_until BETWEEN 0 AND 23),
  version INTEGER NOT NULL CHECK(version > 0)
);
CREATE TABLE c_expense_alert_deliveries (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES c_members(member_id),
  digest_day TEXT,
  attempted_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('accepted','development','rejected','rate_limited','uncertain')),
  provider_message_id TEXT,
  code TEXT,
  UNIQUE(member_id,digest_day)
);
CREATE TABLE c_expense_alerts (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES c_members(member_id),
  claim_id TEXT NOT NULL REFERENCES c_claims(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('submitted','approved','returned','rejected','held','reminder')),
  created_at TEXT NOT NULL,
  reminder_key TEXT REFERENCES c_reminder_items(key) ON DELETE CASCADE,
  reminder_step INTEGER,
  business_days INTEGER,
  delivery_id TEXT REFERENCES c_expense_alert_deliveries(id),
  UNIQUE(reminder_key,reminder_step)
);
CREATE INDEX c_expense_alerts_pending ON c_expense_alerts(created_at) WHERE delivery_id IS NULL;
CREATE INDEX c_expense_alerts_member ON c_expense_alerts(member_id);
CREATE INDEX c_expense_alerts_claim ON c_expense_alerts(claim_id);
