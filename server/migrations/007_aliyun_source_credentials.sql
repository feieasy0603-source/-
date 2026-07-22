CREATE TEMPORARY TABLE migration_007_preflight (
  failure VARCHAR(128) NOT NULL,
  UNIQUE KEY uq_migration_007_duplicate_provider_name (failure)
);

INSERT INTO migration_007_preflight (failure)
VALUES ('duplicate (provider, name) source labels block migration 007');

INSERT INTO migration_007_preflight (failure)
SELECT 'duplicate (provider, name) source labels block migration 007'
FROM domain_sources
GROUP BY CASE WHEN provider = 'aliyun' AND JSON_UNQUOTE(JSON_EXTRACT(config_summary, '$.credentials')) = 'environment' THEN 'manual' ELSE provider END, name
HAVING COUNT(*) > 1
LIMIT 1;

CREATE TABLE IF NOT EXISTS domain_source_credentials (
  source_id BIGINT UNSIGNED PRIMARY KEY,
  key_id VARCHAR(64) NOT NULL,
  ciphertext TEXT NOT NULL,
  iv VARCHAR(64) NOT NULL,
  auth_tag VARCHAR(64) NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_source_credentials_source FOREIGN KEY (source_id) REFERENCES domain_sources(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE domain_sources
  ADD UNIQUE KEY uq_domain_sources_provider_name (provider, name);

UPDATE domain_sources
SET provider = 'manual', status = 'disabled', last_error = '请在管理端添加阿里云账号并重新选择域名'
WHERE provider = 'aliyun'
  AND JSON_UNQUOTE(JSON_EXTRACT(config_summary, '$.credentials')) = 'environment';

UPDATE domains d
JOIN domain_sources s ON s.id = d.source_id
SET d.status = 'error', d.error_source = 'sync'
WHERE s.provider = 'manual' AND d.status = 'available';
