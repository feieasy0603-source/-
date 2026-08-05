ALTER TABLE audit_logs
  ADD INDEX idx_audit_actor_created (actor_type, actor_id, created_at DESC);
