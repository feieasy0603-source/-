ALTER TABLE root_domain_grants
  MODIFY COLUMN status ENUM('requested','approved','active','rejected','suspended','revoked') NOT NULL DEFAULT 'requested',
  ADD COLUMN order_id BIGINT UNSIGNED NULL AFTER customer_id,
  ADD COLUMN cycle ENUM('monthly','yearly') NOT NULL DEFAULT 'yearly' AFTER contact,
  ADD COLUMN payment_method ENUM('alipay','offline') NOT NULL DEFAULT 'offline' AFTER cycle,
  ADD CONSTRAINT fk_root_grants_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL,
  ADD UNIQUE KEY uq_root_grants_order (order_id);
