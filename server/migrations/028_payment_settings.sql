CREATE TABLE IF NOT EXISTS payment_settings (
  id TINYINT UNSIGNED PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  app_id VARCHAR(64) NOT NULL DEFAULT '',
  gateway VARCHAR(255) NOT NULL DEFAULT 'https://openapi.alipay.com/gateway.do',
  public_base_url VARCHAR(255) NOT NULL DEFAULT '',
  credentials_key_id VARCHAR(64) NULL,
  credentials_ciphertext MEDIUMTEXT NULL,
  credentials_iv VARCHAR(64) NULL,
  credentials_auth_tag VARCHAR(64) NULL,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_payment_settings_admin FOREIGN KEY (updated_by) REFERENCES admins(id) ON DELETE SET NULL,
  CONSTRAINT chk_payment_settings_singleton CHECK (id = 1)
);

INSERT IGNORE INTO payment_settings (id) VALUES (1);
