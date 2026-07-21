ALTER TABLE domains
  ADD COLUMN error_source ENUM('sync','dns') NULL AFTER status;

UPDATE domains SET error_source='dns' WHERE status='error' AND error_source IS NULL;
