ALTER TABLE payment_settings
  ADD COLUMN seller_id VARCHAR(32) NOT NULL DEFAULT '' AFTER app_id;

CREATE TABLE IF NOT EXISTS alipay_message_receipts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  notify_id VARCHAR(128) NOT NULL UNIQUE,
  message_method VARCHAR(100) NOT NULL,
  order_number VARCHAR(64) NOT NULL,
  trade_number VARCHAR(64) NOT NULL,
  request_number VARCHAR(64) NOT NULL,
  result_status VARCHAR(16) NOT NULL,
  amount DECIMAL(10,2) NULL,
  raw_payload JSON NOT NULL,
  received_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_alipay_messages_order (order_number, received_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
