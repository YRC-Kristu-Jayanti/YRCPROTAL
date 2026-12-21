-- Preserve institutional history while allowing a login account and its
-- personally identifying volunteer profile fields to be removed.

ALTER TABLE volunteers
  ADD COLUMN identity_redacted_at TIMESTAMPTZ,
  ALTER COLUMN user_id DROP NOT NULL,
  ALTER COLUMN mobile_number DROP NOT NULL;
ALTER TABLE volunteers
  DROP CONSTRAINT volunteers_user_id_fkey,
  ADD CONSTRAINT volunteers_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE attendance_records
  ALTER COLUMN marked_by DROP NOT NULL;
ALTER TABLE attendance_records
  DROP CONSTRAINT attendance_records_marked_by_fkey,
  ADD CONSTRAINT attendance_records_marked_by_fkey
    FOREIGN KEY (marked_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE attendance_audit_logs
  ALTER COLUMN performed_by DROP NOT NULL;
ALTER TABLE attendance_audit_logs
  DROP CONSTRAINT attendance_audit_logs_performed_by_fkey,
  ADD CONSTRAINT attendance_audit_logs_performed_by_fkey
    FOREIGN KEY (performed_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE department_assignments
  ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE department_assignments
  DROP CONSTRAINT department_assignments_user_id_fkey,
  ADD CONSTRAINT department_assignments_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

-- user_id is part of the old primary key, so use a surrogate row identity
-- before allowing the deleted coordinator link to become NULL.
ALTER TABLE event_coordinators
  ADD COLUMN id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE event_coordinators
  DROP CONSTRAINT event_coordinators_pkey,
  ADD CONSTRAINT event_coordinators_pkey PRIMARY KEY (id),
  ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE event_coordinators
  DROP CONSTRAINT event_coordinators_user_id_fkey,
  ADD CONSTRAINT event_coordinators_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX event_coordinators_event_user_unique_idx
  ON event_coordinators (event_id, user_id)
  WHERE user_id IS NOT NULL;

ALTER TABLE volunteer_applications
  ADD COLUMN identity_redacted_at TIMESTAMPTZ,
  ALTER COLUMN date_of_birth DROP NOT NULL,
  ALTER COLUMN mobile_number DROP NOT NULL,
  ALTER COLUMN password_hash DROP NOT NULL;
