ALTER TABLE notifications
  ADD COLUMN dedupe_key VARCHAR(255) NULL,
  ADD UNIQUE KEY uq_notifications_dedupe (dedupe_key);
