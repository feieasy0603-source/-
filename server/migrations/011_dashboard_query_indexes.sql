ALTER TABLE domains
  ADD INDEX idx_domains_active_id (removed_at, id),
  ADD INDEX idx_domains_error_name (removed_at, status, name);

ALTER TABLE subscriptions
  ADD INDEX idx_subscriptions_status_domain (status, domain_id),
  ADD INDEX idx_subscriptions_status_renewal (status, auto_renew);

ALTER TABLE payment_transactions
  ADD INDEX idx_payment_transactions_status (status);
