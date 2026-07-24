ALTER TABLE domains ADD COLUMN removed_at DATETIME(6) NULL AFTER synced_at;
ALTER TABLE domains ADD INDEX idx_domains_pool (removed_at, status);
