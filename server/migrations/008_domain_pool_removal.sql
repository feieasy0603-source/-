ALTER TABLE domains
  ADD COLUMN removed_at DATETIME(6) NULL AFTER synced_at,
  ADD INDEX idx_domains_pool (removed_at, status);
