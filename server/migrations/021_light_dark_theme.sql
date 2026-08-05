ALTER TABLE site_settings
  ADD COLUMN theme_mode ENUM('light', 'dark') NOT NULL DEFAULT 'light' AFTER favicon_url;
