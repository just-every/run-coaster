ALTER TABLE c_program_feeds ADD COLUMN delivery_schedule TEXT NOT NULL DEFAULT 'daily'
  CHECK(delivery_schedule IN ('daily', 'us-business-days'));
