ALTER TABLE plans
  DROP INDEX kind,
  MODIFY COLUMN record_limit INT UNSIGNED NULL,
  ADD COLUMN max_host_depth TINYINT UNSIGNED NULL AFTER record_limit,
  ADD COLUMN status ENUM('active','disabled') NOT NULL DEFAULT 'active' AFTER max_host_depth,
  ADD COLUMN sort_order INT UNSIGNED NOT NULL DEFAULT 100 AFTER status,
  ADD INDEX idx_plans_catalog (kind, status, sort_order, id);

ALTER TABLE orders
  ADD COLUMN plan_id BIGINT UNSIGNED NULL AFTER plan_kind,
  ADD CONSTRAINT fk_orders_plan FOREIGN KEY (plan_id) REFERENCES plans(id) ON DELETE RESTRICT,
  ADD INDEX idx_orders_plan (plan_id);

UPDATE orders o
JOIN plans p ON p.kind=o.plan_kind
SET o.plan_id=p.id
WHERE o.plan_id IS NULL;

ALTER TABLE subscriptions
  ADD COLUMN plan_id BIGINT UNSIGNED NULL AFTER plan_kind,
  ADD CONSTRAINT fk_subscriptions_plan FOREIGN KEY (plan_id) REFERENCES plans(id) ON DELETE RESTRICT,
  ADD INDEX idx_subscriptions_plan (plan_id);

UPDATE subscriptions s
JOIN plans p ON p.kind=s.plan_kind
SET s.plan_id=p.id
WHERE s.plan_id IS NULL;

ALTER TABLE root_domain_grants
  ADD COLUMN plan_id BIGINT UNSIGNED NULL AFTER customer_id,
  ADD CONSTRAINT fk_root_grants_plan FOREIGN KEY (plan_id) REFERENCES plans(id) ON DELETE RESTRICT,
  ADD INDEX idx_root_grants_plan (plan_id);

UPDATE root_domain_grants g
JOIN plans p ON p.kind='root'
SET g.plan_id=p.id
WHERE g.plan_id IS NULL;
