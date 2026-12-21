import React, { useEffect, useState } from 'react';
import { KeyRound, Plus, ShieldCheck, Trash2, UserX } from 'lucide-react';
import { ApiError, api } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import {
  GlassCard,
  Modal,
  PageHeader,
  StatusBadge,
  btnPrimaryCls,
  btnSecondaryCls,
  inputCls,
} from '../components/ui/GlassUI';
import { DepartmentPicker } from '../components/ui/DepartmentPicker';
import { PERMISSIONS, ROLES } from '@yrc/shared';

export function UsersPage() {
  const { user: currentUser, hasPermission } = useAuth();
  const canManageAllUsers = hasPermission(PERMISSIONS.USERS_MANAGE);
  const canReviewScopedUsers = currentUser?.role === ROLES.DEPARTMENT_ADMIN
    && hasPermission(PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED);
  const [users, setUsers] = useState<any[]>([]);
  const [departments, setDepartments] = useState<any[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<any | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const [deletePassword, setDeletePassword] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [actionUserId, setActionUserId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteSuccess, setDeleteSuccess] = useState<string | null>(null);
  const [deleteImpact, setDeleteImpact] = useState<any | null>(null);
  const [deleteReason, setDeleteReason] = useState('');
  const [loadingDeleteImpact, setLoadingDeleteImpact] = useState(false);
  const [deleteImpactError, setDeleteImpactError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    email: '',
    fullName: '',
    password: '',
    roleCode: 'DEPARTMENT_ADMIN',
    departmentId: '',
  });

  const load = async () => {
    setLoading(true);
    setListError(null);
    try {
      const result = await api.get<{ users: any[] }>('/users');
      setUsers(result.users);
    } catch (err) {
      setListError(err instanceof ApiError ? err.message : 'Could not load user accounts. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    api.get<any[]>('/departments').then((depts) => {
      setDepartments(depts);
      setForm((f) => ({ ...f, departmentId: f.departmentId || depts[0]?.id || '' }));
    }).catch((err) => {
      setError(err instanceof ApiError ? err.message : 'Could not load departments for account creation.');
    });
  }, []);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    setError(null);
    setCreating(true);
    try {
      await api.post('/users', {
        ...form,
        departmentId: form.roleCode === 'SUPER_ADMIN' ? null : form.departmentId,
      });
      setCreateOpen(false);
      setForm({ ...form, email: '', fullName: '', password: '' });
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create account.');
    } finally {
      setCreating(false);
    }
  };

  const toggleStatus = async (u: any) => {
    if (actionUserId !== null) return;
    const next = u.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
    setActionUserId(u.id);
    setError(null);
    try {
      await api.patch(`/users/${u.id}`, { status: next });
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Failed to ${next === 'ACTIVE' ? 'activate' : 'suspend'} this account.`);
    } finally {
      setActionUserId(null);
    }
  };

  const revokeSessions = async (u: any) => {
    if (actionUserId !== null) return;
    setError(null);
    setActionUserId(u.id);
    try {
      await api.patch(`/users/${u.id}`, { invalidateSessions: true });
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to revoke sessions for this account.');
    } finally {
      setActionUserId(null);
    }
  };

  const reviewDeletion = async (u: any) => {
    if (loadingDeleteImpact || deleting) return;
    setDeleteTarget(u);
    setDeleteConfirmation('');
    setDeletePassword('');
    setDeleteReason('');
    setDeleteImpact(null);
    setDeleteImpactError(null);
    setDeleteError(null);
    setDeleteSuccess(null);
    setLoadingDeleteImpact(true);
    try {
      setDeleteImpact(await api.get(`/users/${u.id}/deletion-impact`));
    } catch (err) {
      setDeleteImpactError(err instanceof ApiError ? err.message : 'Could not load the deletion impact review.');
    } finally {
      setLoadingDeleteImpact(false);
    }
  };

  const permanentlyDeleteUser = async () => {
    if (deleting || loadingDeleteImpact || !deleteImpact || !deleteTarget || deleteReason.trim().length < 10 || !deletePassword
      || deleteConfirmation.trim().toLowerCase() !== deleteTarget.email.toLowerCase()) return;
    setError(null);
    setDeleteError(null);
    setDeleteSuccess(null);
    setDeleting(true);
    try {
      await api.delete(`/users/${deleteTarget.id}`, { reason: deleteReason.trim(), currentPassword: deletePassword });
      setDeleteSuccess('Account permanently deleted.');
      setDeleteTarget(null);
      setDeleteConfirmation('');
      setDeleteReason('');
      setDeletePassword('');
      setDeleteImpact(null);
      await load();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Failed to permanently delete this account.';
      setDeleteError(message);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="User & Role Governance"
        subtitle="Create, suspend, and manage institutional YRC user accounts and session security"
        actions={canManageAllUsers ? (
          <button type="button" onClick={() => setCreateOpen(true)} disabled={creating} className={`${btnPrimaryCls} disabled:cursor-not-allowed disabled:opacity-50`}>
            <Plus className="w-4 h-4" /> Create Staff / Leader Account
          </button>
        ) : undefined}
      />

      {error && <div className="rounded-xl bg-rose-500/15 border border-rose-500/30 p-3 text-xs text-rose-200">{error}</div>}
      {deleteSuccess && <div role="status" className="rounded-xl bg-emerald-500/15 border border-emerald-500/30 p-3 text-xs text-emerald-200">{deleteSuccess}</div>}

      <GlassCard className="overflow-hidden p-0">
        {loading ? (
          <div role="status" className="p-8 text-center text-sm text-zinc-400">Loading user accounts…</div>
        ) : listError ? (
          <div role="alert" className="m-5 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
            <p className="font-semibold">User accounts could not be loaded</p>
            <p className="mt-1">{listError}</p>
            <button type="button" onClick={() => void load()} className={`${btnSecondaryCls} mt-3`}>Retry</button>
          </div>
        ) : users.length === 0 ? (
          <div className="p-8 text-center text-sm text-zinc-400">No institutional user accounts found.</div>
        ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-white/[0.04] text-zinc-400 uppercase tracking-wider border-b border-white/10">
              <tr>
                <th className="px-4 py-3">User</th>
                <th className="px-4 py-3">Role</th>
                <th className="px-4 py-3">Department Scope</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Last Login</th>
                <th className="px-4 py-3 text-right">Security</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {users.map((u) => (
                <tr key={u.id} className="hover:bg-white/[0.03]">
                  <td className="px-4 py-3">
                    <p className="font-medium text-white">{u.full_name}</p>
                    <p className="text-zinc-400">{u.email}</p>
                  </td>
                  <td className="px-4 py-3 text-amber-300 font-medium">{u.role_name}</td>
                  <td className="px-4 py-3 text-zinc-300">
                    {u.role_code === 'SUPER_ADMIN'
                      ? 'University-Wide'
                      : u.departments?.map((d: any) => d.departmentName).join(', ') || '—'}
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={u.status} />
                  </td>
                  <td className="px-4 py-3 text-zinc-500">
                    {u.last_login_at ? new Date(u.last_login_at).toLocaleString() : 'Never'}
                  </td>
                  <td className="px-4 py-3 text-right space-x-2 whitespace-nowrap">
                    {canManageAllUsers && <><button
                      type="button"
                      onClick={() => void revokeSessions(u)}
                      disabled={actionUserId !== null || deleting}
                      className={`${btnSecondaryCls} py-1 px-2.5 text-xs`}
                      title="Force Session Invalidation"
                    >
                      <KeyRound className="w-3 h-3" /> {actionUserId === u.id ? 'Working…' : 'Revoke'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void toggleStatus(u)}
                      disabled={actionUserId !== null || deleting}
                      className={`${btnSecondaryCls} py-1 px-2.5 text-xs`}
                    >
                      {u.status === 'ACTIVE' ? (
                        <>
                          <UserX className="w-3 h-3 text-rose-400" /> Suspend
                        </>
                      ) : (
                        <>
                          <ShieldCheck className="w-3 h-3 text-emerald-400" /> Activate
                        </>
                      )}
                    </button></>}
                    {(canManageAllUsers || canReviewScopedUsers) && <button
                      type="button"
                      onClick={() => void reviewDeletion(u)}
                      disabled={u.id === currentUser?.id || actionUserId !== null || deleting || loadingDeleteImpact}
                      className={`${btnSecondaryCls} py-1 px-2.5 text-xs text-rose-300 disabled:cursor-not-allowed disabled:opacity-40`}
                      title={u.id === currentUser?.id
                        ? 'You cannot permanently delete your own account.'
                        : 'Permanently delete this account'}
                    >
                      <Trash2 className="w-3 h-3" /> Delete
                    </button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        )}
      </GlassCard>

      <Modal open={createOpen} onClose={() => { if (!creating) setCreateOpen(false); }} title="Create Institutional Account">
        <form onSubmit={handleCreate} className="space-y-3">
          <input required placeholder="Full Name *" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} className={inputCls} />
          <input type="email" required placeholder="Institutional Email *" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className={inputCls} />
          <select value={form.roleCode} onChange={(e) => setForm({ ...form, roleCode: e.target.value })} className={inputCls}>
            <option value="DEPARTMENT_ADMIN" className="bg-zinc-900">Department Admin</option>
            <option value="DEPARTMENT_LEADER" className="bg-zinc-900">Department Leader</option>
            <option value="JOINT_SECRETARY" className="bg-zinc-900">Joint Secretary</option>
            <option value="SUPER_ADMIN" className="bg-zinc-900">Super Admin</option>
          </select>
          {form.roleCode !== 'SUPER_ADMIN' && (
            <DepartmentPicker options={departments} value={form.departmentId} onChange={(departmentId) => setForm({ ...form, departmentId })} placeholder="Type a department" ariaLabel="Account department" />
          )}
          <input type="password" required minLength={8} placeholder="Password (min 8 chars) *" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} className={inputCls} />
          <button type="submit" disabled={creating} className={`${btnPrimaryCls} w-full disabled:cursor-not-allowed disabled:opacity-50`}>{creating ? 'Creating…' : 'Create Account'}</button>
        </form>
      </Modal>

      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (deleting || loadingDeleteImpact) return;
          setDeleteTarget(null);
          setDeleteConfirmation('');
          setDeletePassword('');
          setDeleteReason('');
          setDeleteImpact(null);
        }}
        title="Permanently Delete Account"
      >
        {deleteTarget && (
          <div className="space-y-4">
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-100">
              <p className="font-semibold">This action cannot be undone.</p>
              <p className="mt-1 text-xs text-rose-100/80">
                The login account and credentials will be permanently removed. Required institutional history and certificate files will be retained; linked personal identity will be redacted where retention requires it. No files are deleted. Verify with your current password to continue.
              </p>
            </div>
            {loadingDeleteImpact && <div role="status" className="rounded-lg border border-white/10 p-3 text-sm text-zinc-300">Loading account and retained-record review…</div>}
            {deleteImpactError && <div role="alert" className="rounded-xl border border-rose-500/40 bg-rose-500/15 p-3 text-sm text-rose-100">{deleteImpactError}</div>}
            {deleteImpact && <div className="rounded-xl border border-white/10 bg-black/20 p-4 text-xs text-zinc-300">
              <p className="font-semibold text-white">Account review</p>
              <p className="mt-1">{deleteImpact.account.fullName} · {deleteImpact.account.roleCode} · {deleteImpact.account.status}</p>
              <p className="mt-1">Department: {deleteImpact.account.departments.map((d: any) => d.departmentName).join(', ') || 'None'}</p>
              <p className="mt-1">Volunteer profile: {deleteImpact.account.hasVolunteerProfile ? 'Retained and anonymised' : 'Not associated'}</p>
              <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
                {Object.entries({
                  Applications: deleteImpact.counts.applications,
                  'Academic enrollments': deleteImpact.counts.academicEnrollments,
                  Attendance: deleteImpact.counts.attendance,
                  'Attendance audit': deleteImpact.counts.attendanceAudit,
                  'Event participation': deleteImpact.counts.eventParticipation,
                  Activities: deleteImpact.counts.activities,
                  Eligibility: deleteImpact.counts.eligibility,
                  Certificates: deleteImpact.counts.certificates,
                  'Department assignments': deleteImpact.counts.departmentAssignments,
                  'Event coordinator assignments': deleteImpact.counts.eventCoordinatorAssignments,
                  'Uploaded file references': deleteImpact.counts.uploadedFiles,
                  'Audit history': deleteImpact.counts.auditEntries,
                  Notifications: deleteImpact.counts.notifications,
                  'Announcement receipts': deleteImpact.counts.announcementReadReceipts,
                }).map(([label, count]) => <p key={label}>{label}: <span className="font-semibold text-white">{count}</span></p>)}
              </div>
            </div>}
            {deleteError && <div role="alert" className="rounded-xl border border-rose-500/40 bg-rose-500/15 p-3 text-sm text-rose-100">{deleteError}</div>}
            <label className="block text-xs font-medium text-zinc-300">
              Current password
              <input
                type="password"
                autoComplete="current-password"
                value={deletePassword}
                onChange={(event) => setDeletePassword(event.target.value)}
                className={`${inputCls} mt-2`}
              />
            </label>
            <label className="block text-xs font-medium text-zinc-300">
              Mandatory deletion reason (10–1000 characters)
              <textarea rows={3} maxLength={1000} value={deleteReason} onChange={(event) => setDeleteReason(event.target.value)} className={`${inputCls} mt-2`} />
            </label>
            <label className="block text-xs font-medium text-zinc-300">
              Type <span className="font-mono text-white">{deleteTarget.email}</span> to confirm
              <input
                autoComplete="off"
                value={deleteConfirmation}
                onChange={(event) => setDeleteConfirmation(event.target.value)}
                className={`${inputCls} mt-2`}
                placeholder={deleteTarget.email}
              />
            </label>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteConfirmation('');
                  setDeleteReason('');
                  setDeletePassword('');
                  setDeleteImpact(null);
                }}
                className={btnSecondaryCls}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting || loadingDeleteImpact || !deleteImpact || deleteReason.trim().length < 10 || !deletePassword || deleteConfirmation.trim().toLowerCase() !== deleteTarget.email.toLowerCase()}
                onClick={() => void permanentlyDeleteUser()}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-rose-700 px-4 py-2 text-sm font-semibold text-white transition hover:bg-rose-600 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Trash2 className="h-4 w-4" />
                {deleting ? 'Deleting…' : 'Permanently Delete'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
