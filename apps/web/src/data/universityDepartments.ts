export const UNIVERSITY_DEPARTMENTS = [
  'Department of Commerce',
  'Department of Professional Accounting & Finance',
  'Department of Management',
  'Department of Professional Management Studies',
  'Humanities',
  'Department of Life Sciences',
  'Department of Forensic Science',
  'Department of Physical Sciences',
  'Department of Computer Applications',
  'Department of Computational Studies',
  'Department of Law',
];

export function departmentKey(name: string) {
  return name.trim().replace(/^department\s+of\s+/i, '').toLocaleLowerCase();
}
