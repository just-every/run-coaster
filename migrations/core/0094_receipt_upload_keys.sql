-- Retries of a browser-queued upload resolve to the same immutable original.
ALTER TABLE c_capture_receipts ADD COLUMN upload_key TEXT CHECK (length(upload_key) = 64);
CREATE UNIQUE INDEX c_capture_receipts_upload_key ON c_capture_receipts(upload_key);
CREATE TRIGGER c_capture_receipts_keep_upload_key BEFORE UPDATE OF upload_key ON c_capture_receipts
BEGIN SELECT RAISE(ABORT,'receipt evidence is permanent'); END;
