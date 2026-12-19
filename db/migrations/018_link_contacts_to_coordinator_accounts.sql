-- Link an existing department contact card to its coordinator account.
ALTER TABLE department_convenors
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_department_convenors_unique_user
  ON department_convenors (department_id, user_id)
  WHERE user_id IS NOT NULL;
