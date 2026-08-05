CREATE TABLE IF NOT EXISTS notification_settings (
  id TINYINT UNSIGNED PRIMARY KEY,
  smtp_host VARCHAR(255) NOT NULL DEFAULT '',
  smtp_port SMALLINT UNSIGNED NOT NULL DEFAULT 465,
  smtp_secure BOOLEAN NOT NULL DEFAULT TRUE,
  smtp_user VARCHAR(255) NOT NULL DEFAULT '',
  smtp_from VARCHAR(320) NOT NULL DEFAULT '',
  password_key_id VARCHAR(64) NULL,
  password_ciphertext TEXT NULL,
  password_iv VARCHAR(64) NULL,
  password_auth_tag VARCHAR(64) NULL,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_notification_settings_admin FOREIGN KEY (updated_by) REFERENCES admins(id) ON DELETE SET NULL,
  CONSTRAINT chk_notification_settings_singleton CHECK (id = 1)
);

INSERT IGNORE INTO notification_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS notification_templates (
  template_key VARCHAR(64) PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  subject VARCHAR(200) NOT NULL,
  body TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_notification_templates_admin FOREIGN KEY (updated_by) REFERENCES admins(id) ON DELETE SET NULL
);

INSERT IGNORE INTO notification_templates (template_key, name, subject, body) VALUES
  ('verify_email', '邮箱验证码', '澄域 DNS 邮箱验证码', '您的注册验证码是 {{code}}，10 分钟内有效。'),
  ('reset_password', '密码重置', '澄域 DNS 密码重置验证码', '您的密码重置验证码是 {{code}}，10 分钟内有效。'),
  ('payment_success', '在线付款成功', '澄域 DNS 付款成功', '订单 {{orderNumber}} 已付款成功，解析服务 {{serviceName}} 已生效。'),
  ('offline_payment_confirmed', '线下付款确认', '澄域 DNS 线下付款已确认', '订单 {{orderNumber}} 已确认收款，解析服务 {{serviceName}} 已生效。'),
  ('order_created', '订单创建', '澄域 DNS 订单已创建', '订单 {{orderNumber}} 已创建，服务为 {{serviceName}}，金额 ¥{{amount}}。'),
  ('grant_updated', '主域名授权更新', '澄域 DNS 主域名授权状态更新', '主域名 {{domainName}} 的授权状态已更新为 {{status}}。'),
  ('expiry_reminder', '服务到期提醒', '澄域 DNS 服务即将到期', '解析服务 {{serviceName}} 将于 {{expiresAt}} 到期，请及时续费。');
