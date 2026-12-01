CREATE TABLE c_expense_email_preferences (
  person TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK(version > 0),
  submissions TEXT NOT NULL CHECK(submissions IN ('off','immediate','digest')),
  decisions TEXT NOT NULL CHECK(decisions IN ('off','immediate','digest')),
  reminders TEXT NOT NULL CHECK(reminders IN ('off','immediate','digest')),
  timezone TEXT NOT NULL,
  quiet_from INTEGER NOT NULL CHECK(quiet_from BETWEEN 0 AND 23),
  quiet_until INTEGER NOT NULL CHECK(quiet_until BETWEEN 0 AND 23),
  digest_hour INTEGER NOT NULL CHECK(digest_hour BETWEEN 0 AND 23)
);
