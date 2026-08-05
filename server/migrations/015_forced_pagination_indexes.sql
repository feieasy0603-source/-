ALTER TABLE domains
  ADD INDEX idx_domains_market (removed_at, status, name);

ALTER TABLE domain_namespaces
  ADD INDEX idx_namespaces_customer_status_fqdn (customer_id, status, fqdn);

ALTER TABLE root_domain_grants
  ADD INDEX idx_root_grants_created (created_at DESC);

ALTER TABLE dns_records
  ADD INDEX idx_records_domain_updated (domain_id, updated_at DESC);
