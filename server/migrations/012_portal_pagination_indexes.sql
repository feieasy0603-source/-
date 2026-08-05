ALTER TABLE orders
  ADD INDEX idx_orders_customer_created (customer_id, created_at DESC);

ALTER TABLE root_domain_grants
  ADD INDEX idx_root_grants_customer_created (customer_id, created_at DESC);

ALTER TABLE dns_records
  ADD INDEX idx_records_namespace_updated (namespace_id, updated_at DESC),
  ADD INDEX idx_records_root_updated (domain_id, namespace_id, updated_at DESC);
