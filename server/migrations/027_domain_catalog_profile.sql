ALTER TABLE domains ADD COLUMN registration_status ENUM('unknown','unfiled','filed') NOT NULL DEFAULT 'unknown' AFTER status;
ALTER TABLE domains ADD COLUMN icp_number VARCHAR(120) NULL AFTER registration_status;
ALTER TABLE domains ADD COLUMN registration_note VARCHAR(255) NULL AFTER icp_number;
ALTER TABLE domains ADD COLUMN portal_visible BOOLEAN NOT NULL DEFAULT TRUE AFTER registration_note;
ALTER TABLE domains ADD INDEX idx_domains_portal (removed_at, portal_visible, status, name);
