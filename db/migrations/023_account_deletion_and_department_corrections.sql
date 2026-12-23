CREATE TABLE IF NOT EXISTS department_correction_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  volunteer_id UUID NOT NULL REFERENCES volunteers(id) ON DELETE CASCADE,
  current_department_id UUID NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  requested_department_id UUID NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
  decision_message VARCHAR(500),
  CHECK (
    (status = 'PENDING' AND decided_at IS NULL)
    OR (status <> 'PENDING' AND decided_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_department_correction_one_pending_per_volunteer
  ON department_correction_requests (volunteer_id)
  WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_department_correction_requests_target_status
  ON department_correction_requests (requested_department_id, status, submitted_at DESC);

INSERT INTO permissions (code, module, description)
VALUES (
  'volunteers:review_department_corrections',
  'volunteers',
  'Review department correction requests addressed to departments the leader manages'
)
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'DEPARTMENT_LEADER'
  AND p.code = 'volunteers:review_department_corrections'
ON CONFLICT DO NOTHING;
