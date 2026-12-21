-- Grant department administrators only the account deletion capability that
-- is enforced by department scope in the users API.
INSERT INTO permissions (code, module, description)
VALUES (
  'users:delete_assigned',
  'users',
  'Permanently delete user accounts within departments the administrator manages'
)
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'DEPARTMENT_ADMIN'
  AND p.code = 'users:delete_assigned'
ON CONFLICT DO NOTHING;
