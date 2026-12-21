-- Add durable object-storage metadata without changing existing file IDs,
-- certificate references, URLs, or legacy storage_path values.
ALTER TABLE uploaded_files
  ADD COLUMN storage_provider VARCHAR(16),
  ADD COLUMN storage_key TEXT,
  ADD COLUMN sha256 CHAR(64),
  ADD COLUMN storage_status VARCHAR(16);

ALTER TABLE uploaded_files
  ADD CONSTRAINT uploaded_files_storage_provider_check
    CHECK (storage_provider IS NULL OR storage_provider IN ('local', 'neon')),
  ADD CONSTRAINT uploaded_files_sha256_check
    CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT uploaded_files_storage_status_check
    CHECK (storage_status IS NULL OR storage_status IN ('PENDING', 'READY', 'FAILED')),
  ADD CONSTRAINT uploaded_files_storage_metadata_check
    CHECK (
      (storage_provider IS NULL AND storage_key IS NULL AND sha256 IS NULL AND storage_status IS NULL)
      OR
      (storage_provider IS NOT NULL AND storage_key IS NOT NULL AND sha256 IS NOT NULL AND storage_status IS NOT NULL)
    );

CREATE INDEX idx_uploaded_files_storage_status
  ON uploaded_files (storage_status)
  WHERE storage_status IN ('PENDING', 'FAILED');
