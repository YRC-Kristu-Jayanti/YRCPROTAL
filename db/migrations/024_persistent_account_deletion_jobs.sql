-- Durable, retryable manifest for account deletion. This migration deliberately
-- has no foreign key to users: completed job receipts must survive account removal.
CREATE TABLE account_deletion_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  target_user_id UUID NOT NULL,
  requested_by UUID NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'CLEANUP_PENDING'
    CHECK (status IN ('CLEANUP_PENDING', 'COMPLETED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CHECK ((status = 'CLEANUP_PENDING' AND completed_at IS NULL)
      OR (status = 'COMPLETED' AND completed_at IS NOT NULL))
);

CREATE UNIQUE INDEX account_deletion_one_pending_per_user_idx
  ON account_deletion_jobs (target_user_id) WHERE status = 'CLEANUP_PENDING';
CREATE INDEX account_deletion_completed_user_idx
  ON account_deletion_jobs (target_user_id, completed_at DESC) WHERE status = 'COMPLETED';

CREATE TABLE account_deletion_file_manifest (
  job_id UUID NOT NULL REFERENCES account_deletion_jobs(id) ON DELETE CASCADE,
  file_id UUID NOT NULL,
  storage_provider VARCHAR(16),
  storage_key TEXT,
  storage_path TEXT NOT NULL,
  disposition VARCHAR(16) NOT NULL CHECK (disposition IN ('DELETE', 'PRESERVE')),
  state VARCHAR(16) NOT NULL DEFAULT 'PENDING'
    CHECK (state IN ('PENDING', 'DELETED', 'PRESERVED')),
  preserve_reason VARCHAR(120),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_attempt_at TIMESTAMPTZ,
  last_error VARCHAR(64),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (job_id, file_id),
  CHECK ((disposition = 'DELETE' AND preserve_reason IS NULL)
      OR (disposition = 'PRESERVE' AND preserve_reason IS NOT NULL)),
  CHECK ((disposition = 'DELETE' AND state IN ('PENDING', 'DELETED'))
      OR (disposition = 'PRESERVE' AND state = 'PRESERVED'))
);

CREATE INDEX account_deletion_manifest_pending_idx
  ON account_deletion_file_manifest (job_id, file_id) WHERE state = 'PENDING';
