-- Blood Connect: store blood group on the existing student and application records.
-- No duplicate donor/student table is introduced.
ALTER TABLE volunteers
  ADD COLUMN IF NOT EXISTS blood_group VARCHAR(8);

ALTER TABLE volunteers
  DROP CONSTRAINT IF EXISTS volunteers_blood_group_check;
ALTER TABLE volunteers
  ADD CONSTRAINT volunteers_blood_group_check
  CHECK (blood_group IS NULL OR blood_group IN ('A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'UNKNOWN'));

ALTER TABLE volunteer_applications
  ADD COLUMN IF NOT EXISTS blood_group VARCHAR(8);

ALTER TABLE volunteer_applications
  DROP CONSTRAINT IF EXISTS volunteer_applications_blood_group_check;
ALTER TABLE volunteer_applications
  ADD CONSTRAINT volunteer_applications_blood_group_check
  CHECK (blood_group IS NULL OR blood_group IN ('A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'UNKNOWN'));

CREATE INDEX IF NOT EXISTS idx_volunteers_blood_group_department
  ON volunteers (blood_group, department_id)
  WHERE account_status = 'ACTIVE' AND blood_group IS NOT NULL;

-- Contact-directory visibility requires an explicit student choice.
ALTER TABLE volunteers
  ADD COLUMN IF NOT EXISTS blood_connect_contact_consent BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE volunteer_applications
  ADD COLUMN IF NOT EXISTS blood_connect_contact_consent BOOLEAN NOT NULL DEFAULT FALSE;
