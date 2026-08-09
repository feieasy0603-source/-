CREATE TABLE IF NOT EXISTS admin_role_assignments (
  admin_id BIGINT UNSIGNED PRIMARY KEY,
  role ENUM('super_admin','finance','support','dns_operator','readonly') NOT NULL DEFAULT 'readonly',
  assigned_by BIGINT UNSIGNED NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_admin_role_admin FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE,
  CONSTRAINT fk_admin_role_assigner FOREIGN KEY (assigned_by) REFERENCES admins(id) ON DELETE SET NULL,
  INDEX idx_admin_roles_role (role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO admin_role_assignments (admin_id, role)
SELECT id, 'super_admin' FROM admins;

CREATE TABLE IF NOT EXISTS payment_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  public_id VARCHAR(64) NOT NULL UNIQUE,
  order_id BIGINT UNSIGNED NOT NULL,
  provider ENUM('alipay','offline') NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL,
  provider_trade_no VARCHAR(128) NULL,
  amount DECIMAL(10,2) NULL,
  request_id VARCHAR(64) NULL,
  detail JSON NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_payment_events_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  INDEX idx_payment_events_order_created (order_id, created_at DESC),
  INDEX idx_payment_events_request (request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dns_difference_ignores (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  domain_id BIGINT UNSIGNED NOT NULL,
  difference_key CHAR(64) NOT NULL,
  note VARCHAR(500) NOT NULL,
  ignored_by BIGINT UNSIGNED NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_dns_difference_domain FOREIGN KEY (domain_id) REFERENCES domains(id) ON DELETE CASCADE,
  CONSTRAINT fk_dns_difference_admin FOREIGN KEY (ignored_by) REFERENCES admins(id) ON DELETE SET NULL,
  UNIQUE KEY uq_dns_difference_ignore (domain_id, difference_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS background_job_status (
  job_name VARCHAR(64) PRIMARY KEY,
  running BOOLEAN NOT NULL DEFAULT FALSE,
  last_started_at DATETIME(6) NULL,
  last_finished_at DATETIME(6) NULL,
  last_succeeded_at DATETIME(6) NULL,
  last_error VARCHAR(1000) NULL,
  consecutive_failures INT UNSIGNED NOT NULL DEFAULT 0,
  last_processed_count INT UNSIGNED NOT NULL DEFAULT 0,
  last_duration_ms INT UNSIGNED NOT NULL DEFAULT 0,
  last_detail JSON NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO background_job_status (job_name) VALUES
  ('maintenance'), ('notifications'), ('dns_reconciliation'), ('domain_removal');
