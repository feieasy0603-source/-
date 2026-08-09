CREATE TABLE IF NOT EXISTS operations_alert_settings (
  id TINYINT UNSIGNED PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  failure_threshold SMALLINT UNSIGNED NOT NULL DEFAULT 3,
  backlog_threshold INT UNSIGNED NOT NULL DEFAULT 100,
  cooldown_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 30,
  webhook_key_id VARCHAR(64) NULL,
  webhook_ciphertext MEDIUMTEXT NULL,
  webhook_iv VARCHAR(64) NULL,
  webhook_auth_tag VARCHAR(64) NULL,
  last_alert_at DATETIME(6) NULL,
  last_alert_key VARCHAR(255) NULL,
  last_delivery_error VARCHAR(1000) NULL,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_operations_alert_admin FOREIGN KEY (updated_by) REFERENCES admins(id) ON DELETE SET NULL,
  CONSTRAINT chk_operations_alert_singleton CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO operations_alert_settings (id) VALUES (1);

ALTER TABLE customers
  ADD INDEX idx_customers_name (name),
  ADD INDEX idx_customers_company (company),
  ADD INDEX idx_customers_email (email),
  ADD INDEX idx_customers_phone (phone);

ALTER TABLE domains ADD INDEX idx_domains_name (name);

ALTER TABLE orders ADD INDEX idx_orders_service_name (service_name);

ALTER TABLE dns_records
  ADD INDEX idx_records_domain_host (domain_id, host),
  ADD INDEX idx_records_domain_type (domain_id, type);
