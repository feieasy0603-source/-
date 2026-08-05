CREATE TABLE IF NOT EXISTS site_settings (
  id TINYINT UNSIGNED PRIMARY KEY,
  brand_name VARCHAR(50) NOT NULL,
  brand_mark VARCHAR(8) NOT NULL,
  admin_title VARCHAR(100) NOT NULL,
  portal_title VARCHAR(100) NOT NULL,
  favicon_url VARCHAR(1000) NOT NULL,
  primary_color CHAR(7) NOT NULL,
  accent_color CHAR(7) NOT NULL,
  sidebar_color CHAR(7) NOT NULL,
  surface_color CHAR(7) NOT NULL,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_site_settings_admin FOREIGN KEY (updated_by) REFERENCES admins(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO site_settings (id, brand_name, brand_mark, admin_title, portal_title, favicon_url, primary_color, accent_color, sidebar_color, surface_color)
VALUES (1, '澄域 DNS', '澄', '澄域 DNS · 运营管理端', '澄域 DNS · 客户门户', '/favicon.svg', '#16806c', '#c47a16', '#123c35', '#f6f8f7');
