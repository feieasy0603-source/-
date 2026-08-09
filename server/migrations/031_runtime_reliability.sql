CREATE TABLE IF NOT EXISTS maintenance_job_state (
  job_name VARCHAR(64) PRIMARY KEY,
  last_started_at DATETIME(6) NULL,
  last_finished_at DATETIME(6) NULL,
  last_succeeded_at DATETIME(6) NULL,
  last_cleanup_at DATETIME(6) NULL,
  last_error VARCHAR(1000) NULL,
  last_released_orders INT UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
