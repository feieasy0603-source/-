ALTER TABLE orders
  ADD INDEX idx_orders_status_created (status, created_at DESC);
