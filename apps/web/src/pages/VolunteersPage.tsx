import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { FileSpreadsheet, Plus, Search, UserCheck, UserX } from 'lucide-react';
import { PERMISSIONS, ROLES } from '@yrc/shared';
import { useAuth } from '../context/AuthContext';
import { ApiError, api } from '../lib/api';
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

export function VolunteersPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { hasPermission, user } = useAuth();
  const [volunteers, setVolunteers] = useState<any[]>([]);
  const [pendingRegistrations, setPendingRegistrations] = useState<any[]>([]);
  const [departmentCorrectionRequests, setDepartmentCorrectionRequests] = useState<any[]>([]);
  const [processingCorrectionId, setProcessingCorrectionId] = useState<string | null>(null);
  const pendingRegistrationsRequestRef = useRef(0);
  const [showPendingRegistrations, setShowPendingRegistrations] = useState(false);
  const [processingRegistrationId, setProcessingRegistrationId] = useState<string | null>(null);
  const processingRegistrationRef = useRef<string | null>(null);
  const [registrationFilter, setRegistrationFilter] = useState('PENDING_APPROVAL');
  const [registrationSearch, setRegistrationSearch] = useState('');
  const [rejectionReasons, setRejectionReasons] = useState<Record<string, string>>({});
  const [verifiedApplicationEmails, setVerifiedApplicationEmails] = useState<Record<string, boolean>>({});
  const [departments, setDepartments] = useState<any[]>([]);
  const [batches, setBatches] = useState<any[]>([]);
  const [semesters, setSemesters] = useState<any[]>([]);
  const [filters, setFilters] = useState({ search: '', departmentId: '', batchId: searchParams.get('batchId') ?? '', semesterId: '', status: '' });

  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [profileData, setProfileData] = useState<any | null>(null);
  const [importResult, setImportResult] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [newVol, setNewVol] = useState({
    fullName: '',
    registrationNumber: '',
    departmentId: '',
    course: '',
    batchId: '',
    email: '',
    mobileNumber: '',
    gender: 'PREFER_NOT_TO_SAY',
    password: 'KjuYrc@2026',
  });

  const canReviewRegistrations = hasPermission(PERMISSIONS.VOLUNTEERS_REVIEW_REGISTRATIONS);
  const canReviewDepartmentCorrections = user?.role === ROLES.SUPER_ADMIN
    || hasPermission(PERMISSIONS.VOLUNTEERS_REVIEW_DEPARTMENT_CORRECTIONS);
  const canDecideDepartmentCorrections = user?.role === ROLES.DEPARTMENT_LEADER
    && hasPermission(PERMISSIONS.VOLUNTEERS_REVIEW_DEPARTMENT_CORRECTIONS);

  const loadDepartmentCorrectionRequests = useCallback(async () => {
    if (!canReviewDepartmentCorrections) return;
    try {
      setDepartmentCorrectionRequests(await api.get<any[]>('/volunteers/department-corrections/inbox'));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load department correction requests.');
    }
  }, [canReviewDepartmentCorrections]);

  const reviewDepartmentCorrection = async (request: any, decision: 'APPROVED' | 'REJECTED') => {
    if (processingCorrectionId) return;
    const confirmText = decision === 'APPROVED'
      ? `Approve the move to ${request.requested_department_name} for ${request.full_name}?`
      : `Reject the department correction request from ${request.full_name}?`;
    if (!window.confirm(confirmText)) return;
    setProcessingCorrectionId(request.id);
    setError(null);
    try {
      await api.post(`/volunteers/department-corrections/${request.id}/decision`, { decision });
      await Promise.all([loadDepartmentCorrectionRequests(), loadVolunteers()]);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not decide this department correction request.');
    } finally {
      setProcessingCorrectionId(null);
    }
  };

  const loadVolunteers = useCallback(() => {
    const q = new URLSearchParams();
    Object.entries(filters).forEach(([k, v]) => {
      if (v) q.set(k, v);
    });
    return api.get<any[]>(`/volunteers?${q.toString()}`).then(setVolunteers);
  }, [filters]);

  useEffect(() => {
    const batchId = searchParams.get('batchId') ?? '';
    setFilters((current) => current.batchId === batchId ? current : { ...current, batchId });
  }, [searchParams]);

  const loadPendingRegistrations = useCallback(async () => {
    const requestId = ++pendingRegistrationsRequestRef.current;
    if (!canReviewRegistrations) return;
    try {
      const data = await api.get<any[]>('/volunteers/registrations');
      if (pendingRegistrationsRequestRef.current === requestId) setPendingRegistrations(data);
    } catch (err) {
      if (pendingRegistrationsRequestRef.current === requestId) {
        setError(err instanceof ApiError ? err.message : 'Unable to load pending registrations.');
      }
    }
  }, [canReviewRegistrations]);

  useEffect(() => {
    Promise.all([
      api.get<any[]>('/departments'),
      api.get<{ batches: any[]; semesterDefinitions: any[] }>('/batches'),
    ]).then(([depts, batchData]) => {
      const scopedDepts = depts.filter((d) => d.status === 'ACTIVE' && (d.isAssignedScope !== false || d.total_volunteers !== undefined));
      setDepartments(scopedDepts);
      setBatches(batchData.batches);
      setSemesters(batchData.semesterDefinitions);
      setNewVol((f) => ({
        ...f,
        departmentId: scopedDepts[0]?.id ?? '',
        batchId: batchData.batches[0]?.id ?? '',
      }));
    });
  }, []);

  useEffect(() => {
    loadVolunteers();
  }, [loadVolunteers]);

  useEffect(() => {
    void loadPendingRegistrations();
  }, [loadPendingRegistrations]);

  useEffect(() => {
    void loadDepartmentCorrectionRequests();
  }, [loadDepartmentCorrectionRequests]);

  useEffect(() => () => {
    pendingRegistrationsRequestRef.current += 1;
  }, []);

  const reviewRegistration = async (registration: any, action: 'approve' | 'reject' | 'reconsider') => {
    if (processingRegistrationRef.current !== null) return;
    const reason = rejectionReasons[registration.id]?.trim() ?? '';
    if (action === 'reject' && reason.length < 3) {
      setError('Enter a rejection reason before rejecting the application.');
      return;
    }
    if (action === 'reject' && !window.confirm(`Reject ${registration.full_name}'s volunteer application?`)) return;
    processingRegistrationRef.current = registration.id;
    setProcessingRegistrationId(registration.id);
    setError(null);
    try {
      await api.post(`/volunteers/registrations/${registration.id}/decision`, { action, ...(action === 'reject' ? { reason } : {}), ...(action === 'approve' ? { emailOwnershipVerified: verifiedApplicationEmails[registration.id] === true } : {}) });
      setPendingRegistrations((current) => current.filter((item) => item.id !== registration.id));
      try {
        await Promise.all([loadPendingRegistrations(), loadVolunteers()]);
      } catch {
        setError('Decision saved, but the lists could not refresh. Use Retry to reload them.');
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Unable to ${action} this registration.`);
    } finally {
      processingRegistrationRef.current = null;
      setProcessingRegistrationId(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api.post('/volunteers', newVol);
      setAddOpen(false);
      loadVolunteers();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to register volunteer.');
    }
  };

  const handleBulkUpload = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    const fileInput = e.currentTarget.elements.namedItem('file') as HTMLInputElement;
    if (!fileInput?.files?.[0]) return;
    const fd = new FormData();
    fd.append('file', fileInput.files[0]);
    try {
      const res = await api.post('/volunteers/bulk-import', fd);
      setImportResult(res);
      loadVolunteers();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Bulk import failed.');
    }
  };

  const toggleStatus = async (v: any) => {
    const next = v.account_status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    await api.patch(`/volunteers/${v.id}`, { accountStatus: next });
    loadVolunteers();
  };

  const openProfile = async (id: string) => {
    const data = await api.get(`/volunteers/${id}`);
    setProfileData(data);
  };

  const canEdit = hasPermission(PERMISSIONS.VOLUNTEERS_CREATE_EDIT_DEPT);
  const profileCurrentEnrollment = profileData?.enrollments.find(
    (enrollment: any) => enrollment.batch_semester_id === profileData.volunteer.batch_semester_id,
  );
  const profileLastAttendedEvent = profileData?.participation.find(
    (event: any) => event.attendance_status === 'PRESENT',
  );
  const visibleRegistrations = pendingRegistrations.filter(
    (registration) => (!registrationFilter || registration.status === registrationFilter) &&
      (!registrationSearch || [registration.full_name, registration.registration_number, registration.email]
        .some((value) => String(value ?? '').toLowerCase().includes(registrationSearch.toLowerCase()))),
  );
  const pendingRegistrationCount = pendingRegistrations.filter((registration) => registration.status === 'PENDING_APPROVAL').length;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Volunteer Directory"
        subtitle="Manage KJU YRC student volunteers, batch assignments, and participation profiles"
        actions={
          (canEdit || canReviewRegistrations) && (
            <>
              {canReviewRegistrations && (
                <button
                  type="button"
                  onClick={() => setShowPendingRegistrations((visible) => !visible)}
                  className={btnSecondaryCls}
                >
                  Registration Applications ({pendingRegistrationCount})
                </button>
              )}
              {canEdit && <>
              <button type="button" onClick={() => setImportOpen(true)} className={btnSecondaryCls}>
                <FileSpreadsheet className="w-4 h-4" /> Bulk Import CSV/XLSX
              </button>
              <button type="button" onClick={() => setAddOpen(true)} className={btnPrimaryCls}>
                <Plus className="w-4 h-4" /> Add Volunteer
              </button>
              </>}
            </>
          )
        }
      />

      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-rose-500/15 border border-rose-500/30 p-3 text-xs text-rose-200">
          <span>{error}</span>
          <button type="button" onClick={() => { void loadPendingRegistrations(); void loadVolunteers(); }} className="underline underline-offset-2">Retry refresh</button>
        </div>
      )}

      {canReviewDepartmentCorrections && <GlassCard>
        <div className="mb-4">
          <h2 className="font-display font-bold text-white">Department Correction Requests</h2>
          <p className="mt-1 text-xs text-zinc-400">Only requests addressed to departments in your assigned leader scope appear here.</p>
        </div>
        {departmentCorrectionRequests.length === 0 ? <p className="text-sm text-zinc-500">No requests are awaiting review.</p> :
          <div className="space-y-3">{departmentCorrectionRequests.map((request) => <div key={request.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-4">
            <div className="text-xs">
              <p className="font-semibold text-white">{request.full_name} <span className="font-mono text-amber-300">{request.registration_number}</span></p>
              <p className="mt-1 text-zinc-400">{request.current_department_name} → {request.requested_department_name}</p>
            </div>
            {canDecideDepartmentCorrections ? <div className="flex gap-2">
              <button type="button" disabled={processingCorrectionId !== null} onClick={() => void reviewDepartmentCorrection(request, 'REJECTED')} className={`${btnSecondaryCls} text-rose-300 disabled:opacity-50`}>{processingCorrectionId === request.id ? 'Working…' : 'Reject'}</button>
              <button type="button" disabled={processingCorrectionId !== null} onClick={() => void reviewDepartmentCorrection(request, 'APPROVED')} className={`${btnPrimaryCls} disabled:opacity-50`}>Approve</button>
            </div> : <span className="text-xs text-zinc-500">View only · decisions are reserved for the receiving Department Leader</span>}
          </div>)}</div>}
      </GlassCard>}

      {showPendingRegistrations && canReviewRegistrations && (
        <GlassCard>
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div>
              <h2 className="font-display font-bold text-white">Volunteer Registration Management</h2>
              <p className="mt-1 text-xs text-zinc-400">Review applications. Accounts are created and activated only after approval.</p>
            </div>
            <span className="text-xs text-amber-300">{pendingRegistrationCount} awaiting review</span>
          </div>
          <div className="mb-4 flex flex-wrap gap-2">
            {[
              ['PENDING_APPROVAL', 'Pending approval'],
              ['APPROVED', 'Approved'],
              ['REJECTED', 'Rejected'],
              ['', 'All applications'],
            ].map(([status, label]) => (
              <button
                key={status || 'all'}
                type="button"
                onClick={() => setRegistrationFilter(status)}
                className={`${registrationFilter === status ? btnPrimaryCls : btnSecondaryCls} py-1.5 px-3 text-xs`}
              >
                {label}{status === 'PENDING_APPROVAL' ? ` (${pendingRegistrationCount})` : ''}
              </button>
            ))}
          </div>
          <div className="relative mb-4">
            <Search className="absolute left-3.5 top-3 h-4 w-4 text-zinc-500" />
            <input
              value={registrationSearch}
              onChange={(event) => setRegistrationSearch(event.target.value)}
              placeholder="Search applicant, registration number, or email"
              className={`${inputCls} pl-10`}
            />
          </div>
          {visibleRegistrations.length === 0 ? (
            <p className="rounded-xl border border-white/10 p-5 text-center text-sm text-zinc-500">No applications match this status.</p>
          ) : (
            <div className="space-y-3">
              {visibleRegistrations.map((registration) => (
                <div key={registration.id} className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
                  <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
                    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-x-6 gap-y-2 text-xs">
                      <div>
                        <p className="font-semibold text-white">{registration.full_name}</p>
                        <p className="mt-0.5 font-mono text-amber-300">{registration.registration_number}</p>
                        <p className="mt-0.5 text-zinc-500">DOB {new Date(registration.date_of_birth).toLocaleDateString()} · {registration.gender?.replaceAll('_', ' ') ?? 'Not provided'}</p>
                      </div>
                      <div>
                        <p className="text-zinc-200">{registration.department_name}</p>
                        <p className="mt-0.5 text-zinc-500">{registration.course}</p>
                      </div>
                      <div>
                        <p className="text-zinc-200">{registration.email}</p>
                        <p className="mt-0.5 text-zinc-500">{registration.mobile_number}</p>
                      </div>
                      <div>
                        <p className="text-zinc-200">{registration.batch_name} · {registration.semester_label}</p>
                        <p className="mt-0.5 text-zinc-500">Submitted {new Date(registration.submitted_at).toLocaleString()}</p>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-col gap-2 sm:min-w-64">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-zinc-400">Status</span>
                        <StatusBadge status={registration.status === 'PENDING_APPROVAL' ? 'PENDING' : registration.status} />
                      </div>
                      {registration.status === 'PENDING_APPROVAL' ? (
                        <>
                          <input
                            value={rejectionReasons[registration.id] ?? ''}
                            onChange={(event) => setRejectionReasons({ ...rejectionReasons, [registration.id]: event.target.value })}
                            placeholder="Reason required if rejecting"
                            maxLength={500}
                            className={`${inputCls} text-xs`}
                          />
                          <label className="flex items-start gap-2 text-[11px] text-zinc-300"><input type="checkbox" checked={verifiedApplicationEmails[registration.id] ?? false} onChange={(event) => setVerifiedApplicationEmails({ ...verifiedApplicationEmails, [registration.id]: event.target.checked })} className="mt-0.5 accent-rose-500" /><span>I verified this applicant controls the university email address above.</span></label>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              disabled={processingRegistrationId !== null || verifiedApplicationEmails[registration.id] !== true}
                              onClick={() => void reviewRegistration(registration, 'approve')}
                              className={`${btnPrimaryCls} flex-1 py-2 text-xs`}
                            >
                              {processingRegistrationId === registration.id ? 'Saving…' : 'Approve'}
                            </button>
                            <button
                              type="button"
                              disabled={processingRegistrationId !== null || (rejectionReasons[registration.id] ?? '').trim().length < 3}
                              onClick={() => void reviewRegistration(registration, 'reject')}
                              className={`${btnSecondaryCls} flex-1 py-2 text-xs`}
                            >
                              Reject
                            </button>
                          </div>
                        </>
                      ) : registration.status === 'REJECTED' ? (
                        <>
                          <p className="text-rose-200">Reason: {registration.rejection_reason}</p>
                          <button
                            type="button"
                            disabled={processingRegistrationId !== null}
                            onClick={() => void reviewRegistration(registration, 'reconsider')}
                            className={`${btnSecondaryCls} py-2 text-xs`}
                          >
                            Reopen for review
                          </button>
                        </>
                      ) : null}
                      {registration.history?.length > 0 && (
                        <details className="text-zinc-400">
                          <summary className="cursor-pointer">Application history</summary>
                          <div className="mt-2 space-y-1">
                            {registration.history.map((entry: any, index: number) => (
                              <p key={`${entry.action}-${index}`} className="text-[10px]">
                                {new Date(entry.created_at).toLocaleString()} · {entry.action.replaceAll('_', ' ')}
                                {entry.actor_name ? ` · ${entry.actor_name}` : ''}
                                {entry.note ? <><br />{entry.note}</> : null}
                              </p>
                            ))}
                          </div>
                        </details>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </GlassCard>
      )}

      {/* Search & Filters */}
      <GlassCard>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="relative lg:col-span-2">
            <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-3" />
            <input
              value={filters.search}
              onChange={(e) => setFilters({ ...filters, search: e.target.value })}
              placeholder="Search name, reg no, or email..."
              className={`${inputCls} pl-10`}
            />
          </div>
          <DepartmentPicker options={departments} value={filters.departmentId} onChange={(departmentId) => setFilters({ ...filters, departmentId })} placeholder="All authorized departments · type to filter" required={false} ariaLabel="Filter by department" />
          <select
            value={filters.batchId}
            onChange={(e) => {
              const batchId = e.target.value;
              setFilters((current) => ({ ...current, batchId }));
              const nextParams = new URLSearchParams(searchParams);
              if (batchId) nextParams.set('batchId', batchId);
              else nextParams.delete('batchId');
              setSearchParams(nextParams);
            }}
            className={inputCls}
          >
            <option value="" className="bg-zinc-900">All Batches</option>
            {batches.map((b) => (
              <option key={b.id} value={b.id} className="bg-zinc-900">{b.name}</option>
            ))}
          </select>
          <select
            value={filters.semesterId}
            onChange={(e) => setFilters({ ...filters, semesterId: e.target.value })}
            className={inputCls}
          >
            <option value="" className="bg-zinc-900">All Semesters</option>
            {semesters.map((s) => (
              <option key={s.id} value={s.id} className="bg-zinc-900">{s.label}</option>
            ))}
          </select>
        </div>
      </GlassCard>

      {/* Volunteer Table */}
      <GlassCard className="overflow-hidden p-0">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-white/[0.04] text-zinc-400 uppercase tracking-wider border-b border-white/10">
              <tr>
                <th className="px-4 py-3">Reg. Number</th>
                <th className="px-4 py-3">Volunteer</th>
                <th className="px-4 py-3">Department & Course</th>
                <th className="px-4 py-3">Batch / Sem</th>
                <th className="px-4 py-3">Eligibility</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {volunteers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-zinc-500">
                    No volunteers match the selected filters.
                  </td>
                </tr>
              ) : (
                volunteers.map((v) => (
                  <tr key={v.id} className="hover:bg-white/[0.03] transition-colors">
                    <td className="px-4 py-3 font-mono font-semibold text-amber-300">
                      {v.registration_number}
                    </td>
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => openProfile(v.id)}
                        className="text-left font-medium text-white text-sm hover:text-amber-300"
                      >
                        {v.full_name}
                      </button>
                      <p className="text-zinc-400">{v.email}</p>
                    </td>
                    <td className="px-4 py-3">
                      <p className="text-zinc-200">{v.department_name}</p>
                      <p className="text-zinc-500">{v.course}</p>
                    </td>
                    <td className="px-4 py-3">
                      <p className="text-zinc-200">{v.batch_code} Batch</p>
                      <p className="text-zinc-500">{v.semester_label}</p>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={v.eligibility_status ?? 'NOT_ELIGIBLE'} />
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={v.account_status} />
                    </td>
                    <td className="px-4 py-3 text-right space-x-2 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => openProfile(v.id)}
                        className="px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-zinc-200"
                      >
                        Profile
                      </button>
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => toggleStatus(v)}
                          className="p-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-zinc-300"
                          title={v.account_status === 'ACTIVE' ? 'Deactivate (preserves history)' : 'Activate'}
                        >
                          {v.account_status === 'ACTIVE' ? (
                            <UserX className="w-3.5 h-3.5 text-rose-400" />
                          ) : (
                            <UserCheck className="w-3.5 h-3.5 text-emerald-400" />
                          )}
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </GlassCard>

      {/* Add Volunteer Modal */}
      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="Register Volunteer">
        <form onSubmit={handleCreate} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <input required placeholder="Full Name *" value={newVol.fullName} onChange={(e) => setNewVol({ ...newVol, fullName: e.target.value })} className={inputCls} />
            <input required placeholder="Reg. No (e.g. 26BCAA101) *" value={newVol.registrationNumber} onChange={(e) => setNewVol({ ...newVol, registrationNumber: e.target.value.toUpperCase() })} className={`${inputCls} font-mono uppercase`} />
            <DepartmentPicker options={departments} value={newVol.departmentId} onChange={(departmentId) => setNewVol({ ...newVol, departmentId })} placeholder="Type a department" ariaLabel="Volunteer department" />
            <input required placeholder="Course *" value={newVol.course} onChange={(e) => setNewVol({ ...newVol, course: e.target.value })} className={inputCls} />
            <select value={newVol.batchId} onChange={(e) => setNewVol({ ...newVol, batchId: e.target.value })} className={inputCls}>
              {batches.map((b) => <option key={b.id} value={b.id} className="bg-zinc-900">{b.name}</option>)}
            </select>
            <select value={newVol.gender} onChange={(e) => setNewVol({ ...newVol, gender: e.target.value })} className={inputCls}>
              <option value="FEMALE" className="bg-zinc-900">Female</option>
              <option value="MALE" className="bg-zinc-900">Male</option>
              <option value="NON_BINARY" className="bg-zinc-900">Non-Binary</option>
              <option value="PREFER_NOT_TO_SAY" className="bg-zinc-900">Prefer not to say</option>
            </select>
            <input type="email" required placeholder="Email *" value={newVol.email} onChange={(e) => setNewVol({ ...newVol, email: e.target.value })} className={inputCls} />
            <input required placeholder="Mobile Number *" value={newVol.mobileNumber} onChange={(e) => setNewVol({ ...newVol, mobileNumber: e.target.value })} className={inputCls} />
          </div>
          <input type="password" required placeholder="Initial Password *" value={newVol.password} onChange={(e) => setNewVol({ ...newVol, password: e.target.value })} className={inputCls} />
          <button type="submit" className={`${btnPrimaryCls} w-full`}>Register Volunteer</button>
        </form>
      </Modal>

      {/* Bulk Import Modal */}
      <Modal open={importOpen} onClose={() => { setImportOpen(false); setImportResult(null); }} title="Bulk Import Volunteers (CSV / Excel)">
        <form onSubmit={handleBulkUpload} className="space-y-4">
          <p className="text-xs text-zinc-400">
            Required columns: <code className="text-amber-300">fullName, registrationNumber, departmentCode, course, batchCode, email, mobileNumber</code>
          </p>
          <input name="file" type="file" accept=".csv,.xlsx" required className={inputCls} />
          <button type="submit" className={`${btnPrimaryCls} w-full`}>Upload & Import</button>
          {importResult && (
            <div className="rounded-xl p-3 bg-white/[0.04] border border-white/10 text-xs space-y-1">
              <p className="text-emerald-300 font-semibold">
                Imported {importResult.imported} of {importResult.totalRows} rows ({importResult.failed} failed)
              </p>
              {importResult.errors?.slice(0, 5).map((er: any, idx: number) => (
                <p key={idx} className="text-rose-300">Row {er.row}: {er.reason}</p>
              ))}
            </div>
          )}
        </form>
      </Modal>

      {/* Volunteer Profile Modal */}
      <Modal open={Boolean(profileData)} onClose={() => setProfileData(null)} title="Volunteer Institutional Profile" maxWidth="max-w-4xl">
        {profileData && (
          <div className="space-y-5">
            <div className="flex flex-col sm:flex-row items-center gap-5 p-4 rounded-2xl bg-white/[0.04] border border-white/10">
              <div className="flex-1 text-xs space-y-1">
                <div className="flex items-center gap-2">
                  <h3 className="text-lg font-bold font-display text-white">{profileData.volunteer.full_name}</h3>
                  <StatusBadge status={profileData.volunteer.account_status} />
                </div>
                <p className="font-mono text-amber-300">{profileData.volunteer.registration_number}</p>
                <p className="text-zinc-300">{profileData.volunteer.department_name} • {profileData.volunteer.course}</p>
                <p className="text-zinc-400">{profileData.volunteer.batch_name} • {profileData.volunteer.semester_label}</p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="rounded-xl border border-white/10 p-3 text-xs">
                <p className="text-zinc-500">Contact details</p>
                <p className="mt-1 text-zinc-200">{profileData.volunteer.email}</p>
                <p className="mt-0.5 text-zinc-200">{profileData.volunteer.mobile_number}</p>
                {profileData.volunteer.gender && <p className="mt-0.5 text-zinc-400">{profileData.volunteer.gender.replaceAll('_', ' ')}</p>}
              </div>
              <div className="rounded-xl border border-white/10 p-3 text-xs">
                <p className="text-zinc-500">Current eligibility</p>
                <div className="mt-1 flex items-center gap-2">
                  <StatusBadge status={profileCurrentEnrollment?.eligibility_status ?? 'NOT_ELIGIBLE'} />
                  {profileCurrentEnrollment && <span className="text-zinc-400">{profileCurrentEnrollment.activities_completed}/{profileCurrentEnrollment.activities_required} activities</span>}
                </div>
              </div>
              <div className="sm:col-span-2 rounded-xl border border-white/10 p-3 text-xs">
                <p className="text-zinc-500">Last attended event</p>
                {profileLastAttendedEvent ? (
                  <p className="mt-1 text-zinc-200">{profileLastAttendedEvent.event_title} · {new Date(profileLastAttendedEvent.event_date).toLocaleDateString()} · {profileLastAttendedEvent.category_name}</p>
                ) : <p className="mt-1 text-zinc-400">No attended events recorded.</p>}
              </div>
            </div>

            <div>
              <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-400 mb-2">Participation & Attendance History</h4>
              <div className="space-y-2 max-h-56 overflow-y-auto">
                {profileData.participation.length === 0 ? (
                  <p className="text-xs text-zinc-500">No historical event records yet.</p>
                ) : (
                  profileData.participation.map((p: any) => (
                    <div key={p.id} className="flex items-center justify-between p-2.5 rounded-xl bg-white/[0.03] text-xs">
                      <div>
                        <p className="font-medium text-white">{p.event_title}</p>
                        <p className="text-zinc-400">{p.category_name} • Credited: {p.credited_semester_label}</p>
                      </div>
                      <StatusBadge status={p.attendance_status} />
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
