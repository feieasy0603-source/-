ALTER TABLE users
  ADD COLUMN admin_id BIGINT UNSIGNED NULL AFTER customer_id,
  ADD UNIQUE KEY uq_users_admin (admin_id),
  ADD CONSTRAINT fk_users_admin FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE SET NULL;
