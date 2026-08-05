ALTER TABLE orders
  ADD COLUMN active_renewal_of BIGINT UNSIGNED GENERATED ALWAYS AS (
    CASE WHEN source='renewal' AND status IN ('pending','review','active') THEN renewal_of ELSE NULL END
  ) VIRTUAL,
  ADD UNIQUE KEY uq_orders_active_renewal (active_renewal_of);
