-- Consolidate the five Humanities-related YRC departments without deleting
-- department rows or historical relationships.
DO $$
DECLARE
  target_id UUID;
BEGIN
  IF (
    SELECT COUNT(*)
    FROM departments
    WHERE code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
  ) <> 5 THEN
    RAISE EXCEPTION 'Expected PSY, ENG, MEDIA, ECON, and SSL departments before Humanities restructure';
  END IF;

  IF EXISTS (
    SELECT 1 FROM departments WHERE code = 'HUM' AND name <> 'Humanities'
  ) OR EXISTS (
    SELECT 1 FROM departments WHERE name = 'Humanities' AND code <> 'HUM'
  ) THEN
    RAISE EXCEPTION 'HUM or Humanities is already used by a different department';
  END IF;

  INSERT INTO departments (code, name, status)
  VALUES ('HUM', 'Humanities', 'ACTIVE')
  ON CONFLICT (code) DO UPDATE
    SET status = 'ACTIVE', updated_at = NOW();

  SELECT id INTO STRICT target_id FROM departments WHERE code = 'HUM' AND name = 'Humanities';

  CREATE TABLE IF NOT EXISTS volunteer_department_migration_notices (
    volunteer_id UUID PRIMARY KEY REFERENCES volunteers(id) ON DELETE CASCADE,
    previous_department_code VARCHAR(30) NOT NULL,
    previous_department_name VARCHAR(150) NOT NULL,
    new_department_code VARCHAR(30) NOT NULL DEFAULT 'HUM',
    new_department_name VARCHAR(150) NOT NULL DEFAULT 'Humanities',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    acknowledged_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS idx_volunteer_department_migration_notices_pending
    ON volunteer_department_migration_notices (volunteer_id)
    WHERE acknowledged_at IS NULL;

  -- Snapshot eligibility before changing any volunteer department IDs. New
  -- Humanities registrations never receive a notice row.
  INSERT INTO volunteer_department_migration_notices (
    volunteer_id, previous_department_code, previous_department_name
  )
  SELECT v.id, d.code, d.name
  FROM volunteers v
  JOIN departments d ON d.id = v.department_id
  WHERE d.code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
  ON CONFLICT (volunteer_id) DO NOTHING;

  -- A linked coordinator may have only one account-linked card per department
  -- (migration 018). Stop rather than silently discard or detach duplicate
  -- account references during consolidation.
  IF EXISTS (
    SELECT dc.user_id
    FROM department_convenors dc
    JOIN departments d ON d.id = dc.department_id
    WHERE dc.user_id IS NOT NULL AND d.code IN ('HUM', 'PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
    GROUP BY dc.user_id
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate linked department convenor cards would conflict in Humanities; reconcile them before migration';
  END IF;

  -- Preserve all assignment rows on their original inactive departments, and
  -- add one active Humanities assignment per user and role.
  INSERT INTO department_assignments (
    user_id, department_id, role_id, is_active, assigned_by, assigned_at, revoked_at
  )
  SELECT DISTINCT ON (da.user_id, da.role_id)
    da.user_id, target_id, da.role_id, TRUE, da.assigned_by, da.assigned_at, NULL
  FROM department_assignments da
  JOIN departments d ON d.id = da.department_id
  WHERE d.code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
    AND da.is_active = TRUE
  ORDER BY da.user_id, da.role_id, da.assigned_at, da.id
  ON CONFLICT (user_id, department_id, role_id) DO UPDATE
    SET is_active = TRUE,
        assigned_by = COALESCE(department_assignments.assigned_by, EXCLUDED.assigned_by),
        assigned_at = LEAST(department_assignments.assigned_at, EXCLUDED.assigned_at),
        revoked_at = NULL;

  -- Carry configured shared-access groups onto Humanities while retaining
  -- their source memberships as historical references. CA/CSTD memberships
  -- remain unchanged unless a group also explicitly included a source dept.
  INSERT INTO department_access_group_members (group_code, department_id, role_id)
  SELECT DISTINCT dag.group_code, target_id, dag.role_id
  FROM department_access_group_members dag
  JOIN departments d ON d.id = dag.department_id
  WHERE d.code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
  ON CONFLICT DO NOTHING;

  UPDATE volunteers
  SET department_id = target_id, updated_at = NOW()
  WHERE department_id IN (
    SELECT id FROM departments WHERE code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
  );

  UPDATE volunteer_applications
  SET department_id = target_id, updated_at = NOW()
  WHERE department_id IN (
    SELECT id FROM departments WHERE code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
  );

  UPDATE events
  SET department_id = target_id, updated_at = NOW()
  WHERE department_id IN (
    SELECT id FROM departments WHERE code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
  );

  -- Retain original event-department join rows and add the Humanities link.
  INSERT INTO event_departments (event_id, department_id)
  SELECT DISTINCT ed.event_id, target_id
  FROM event_departments ed
  JOIN departments d ON d.id = ed.department_id
  WHERE d.code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
  ON CONFLICT (event_id, department_id) DO NOTHING;

  -- Keep old announcement targets for historical traceability and add the
  -- corresponding Humanities target without duplicating equivalent rows.
  INSERT INTO announcement_targets (announcement_id, department_id, batch_id, event_id)
  SELECT DISTINCT old_target.announcement_id, target_id, old_target.batch_id, old_target.event_id
  FROM announcement_targets old_target
  JOIN departments d ON d.id = old_target.department_id
  WHERE d.code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
    AND NOT EXISTS (
      SELECT 1 FROM announcement_targets new_target
      WHERE new_target.announcement_id = old_target.announcement_id
        AND new_target.department_id = target_id
        AND new_target.batch_id IS NOT DISTINCT FROM old_target.batch_id
        AND new_target.event_id IS NOT DISTINCT FROM old_target.event_id
    );

  UPDATE department_convenors
  SET department_id = target_id
  WHERE department_id IN (
    SELECT id FROM departments WHERE code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
  );

  UPDATE department_assignments
  SET is_active = FALSE, revoked_at = COALESCE(revoked_at, NOW())
  WHERE department_id IN (
    SELECT id FROM departments WHERE code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL')
  ) AND is_active = TRUE;

  -- Keep source rows and every remaining FK target for historical records.
  UPDATE departments
  SET status = 'INACTIVE', updated_at = NOW()
  WHERE code IN ('PSY', 'ENG', 'MEDIA', 'ECON', 'SSL');
END $$;
