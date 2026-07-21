CREATE TABLE IF NOT EXISTS domain_namespaces (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  public_id VARCHAR(64) NOT NULL UNIQUE,
  domain_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  normalized_prefix VARCHAR(63) NOT NULL,
  fqdn VARCHAR(253) NOT NULL,
  status ENUM('reserved','active','released','suspended') NOT NULL DEFAULT 'reserved',
  reserved_until DATETIME(6) NULL,
  order_id BIGINT UNSIGNED NULL,
  subscription_id BIGINT UNSIGNED NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_namespaces_domain FOREIGN KEY (domain_id) REFERENCES domains(id),
  CONSTRAINT fk_namespaces_customer FOREIGN KEY (customer_id) REFERENCES customers(id),
  UNIQUE KEY uq_namespaces_domain_prefix (domain_id, normalized_prefix),
  INDEX idx_namespaces_customer_status (customer_id, status),
  INDEX idx_namespaces_expiry (status, reserved_until)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE orders
  ADD COLUMN namespace_id BIGINT UNSIGNED NULL AFTER domain_id,
  ADD COLUMN reservation_expires_at DATETIME(6) NULL AFTER status,
  ADD COLUMN payment_method ENUM('alipay','offline') NULL AFTER reservation_expires_at,
  ADD COLUMN payment_status ENUM('unpaid','pending','paid','failed','refunded') NOT NULL DEFAULT 'unpaid' AFTER payment_method,
  ADD CONSTRAINT fk_orders_namespace FOREIGN KEY (namespace_id) REFERENCES domain_namespaces(id) ON DELETE SET NULL,
  ADD INDEX idx_orders_reservation (status, reservation_expires_at);

ALTER TABLE domain_namespaces
  ADD CONSTRAINT fk_namespaces_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_namespaces_subscription FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS root_domain_grants (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  public_id VARCHAR(64) NOT NULL UNIQUE,
  domain_id BIGINT UNSIGNED NOT NULL UNIQUE,
  customer_id BIGINT UNSIGNED NOT NULL,
  status ENUM('requested','active','rejected','suspended','revoked') NOT NULL DEFAULT 'requested',
  use_case VARCHAR(1000) NOT NULL,
  contact VARCHAR(255) NOT NULL,
  reviewed_by BIGINT UNSIGNED NULL,
  reviewed_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_root_grants_domain FOREIGN KEY (domain_id) REFERENCES domains(id),
  CONSTRAINT fk_root_grants_customer FOREIGN KEY (customer_id) REFERENCES customers(id),
  CONSTRAINT fk_root_grants_admin FOREIGN KEY (reviewed_by) REFERENCES admins(id) ON DELETE SET NULL,
  INDEX idx_root_grants_customer (customer_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dns_change_requests (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  public_id VARCHAR(64) NOT NULL UNIQUE,
  domain_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  action ENUM('create','update','delete') NOT NULL,
  record_id BIGINT UNSIGNED NULL,
  payload JSON NULL,
  status ENUM('requested','approved','rejected') NOT NULL DEFAULT 'requested',
  reviewed_by BIGINT UNSIGNED NULL,
  reviewed_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_dns_requests_domain FOREIGN KEY (domain_id) REFERENCES domains(id),
  CONSTRAINT fk_dns_requests_customer FOREIGN KEY (customer_id) REFERENCES customers(id),
  CONSTRAINT fk_dns_requests_record FOREIGN KEY (record_id) REFERENCES dns_records(id) ON DELETE SET NULL,
  CONSTRAINT fk_dns_requests_admin FOREIGN KEY (reviewed_by) REFERENCES admins(id) ON DELETE SET NULL,
  INDEX idx_dns_requests_status (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE dns_records
  ADD COLUMN namespace_id BIGINT UNSIGNED NULL AFTER domain_id,
  ADD COLUMN created_by_user_id BIGINT UNSIGNED NULL AFTER source,
  ADD CONSTRAINT fk_records_namespace FOREIGN KEY (namespace_id) REFERENCES domain_namespaces(id) ON DELETE CASCADE,
  ADD CONSTRAINT fk_records_user FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  ADD INDEX idx_records_namespace (namespace_id);
