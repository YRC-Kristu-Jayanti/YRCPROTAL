-- Dedicated university-wide Blood Connect access for coordinator roles.
INSERT INTO permissions (code, module, description)
VALUES ('blood_connect:view', 'blood_connect', 'View the university-wide Blood Connect donor directory and contact details')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r CROSS JOIN permissions p
WHERE r.code IN ('SUPER_ADMIN', 'DEPARTMENT_ADMIN', 'DEPARTMENT_LEADER', 'JOINT_SECRETARY')
  AND p.code = 'blood_connect:view'
ON CONFLICT DO NOTHING;
