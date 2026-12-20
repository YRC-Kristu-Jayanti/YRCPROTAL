import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Building2, Mail, Plus, Phone, UserRound } from 'lucide-react';
import { PERMISSIONS, ROLES } from '@yrc/shared';
import { useAuth } from '../context/AuthContext';
import { ApiError, api, apiRequest } from '../lib/api';
import { GlassCard, Modal, PageHeader, StatusBadge, btnPrimaryCls, btnSecondaryCls, inputCls } from '../components/ui/GlassUI';
import { DepartmentPicker } from '../components/ui/DepartmentPicker';

type Department = { id: string; code: string; name: string; isAssignedScope?: boolean };
type Volunteer = {
  id: string; user_id: string; full_name: string; email: string; registration_number: string;
  course: string; batch_code: string; department_id: string; department_name: string;
};
type Assignment = {
  id: string; user_id: string; full_name: string; email: string; user_status: string;
  role_code: string; role_name: string; departmentId: string; departmentName: string; mobile_number: string | null;
};
type ConvenorProfile = { id: string; userId: string; name: string; email: string; phone: string | null; status: string; assignments: Assignment[]; volunteer?: Volunteer };
type DepartmentContact = { id: string; department_id: string; user_id: string | null; department_name: string; name: string; designation: string; email: string | null; phone: string | null; photo_mime_type: string | null; sort_order: number; is_active: boolean; updated_at: string };
type CoordinatorAccount = { id: string; full_name: string; email: string; mobile_number: string | null; role_code: string; role_name: string; department_id: string; department_name: string };

const designation = (code: string) => code === ROLES.DEPARTMENT_LEADER ? 'Department Leader'
  : code === ROLES.JOINT_SECRETARY ? 'Department Joint Secretary' : 'Department Administrator';

export function ConvenorsPage() {
  const { user, hasPermission } = useAuth();
  const [profiles, setProfiles] = useState<ConvenorProfile[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [volunteers, setVolunteers] = useState<Volunteer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [removingAssignmentId, setRemovingAssignmentId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<ConvenorProfile | null>(null);
  const [assignOpen, setAssignOpen] = useState(false);
  const [assignment, setAssignment] = useState({ departmentId: '', userId: '', roleCode: ROLES.DEPARTMENT_LEADER });
  const [accountMode, setAccountMode] = useState<'existing' | 'new'>('new');
  const [newLeader, setNewLeader] = useState({ fullName: '', email: '', password: '' });
  const [saving, setSaving] = useState(false);
  const [contacts, setContacts] = useState<DepartmentContact[]>([]);
  const [coordinatorAccounts, setCoordinatorAccounts] = useState<CoordinatorAccount[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const [editingContact, setEditingContact] = useState<DepartmentContact | null>(null);
  const [contactForm, setContactForm] = useState({ departmentId: '', userId: '', name: '', designation: '', email: '', phone: '', sortOrder: '0' });
  const contactRequestGeneration = useRef(0);
  const contactEditorGeneration = useRef(0);

  const canManage = hasPermission(PERMISSIONS.DEPARTMENTS_CREATE_EDIT)
    || hasPermission(PERMISSIONS.DEPARTMENTS_MANAGE_ASSIGNED);
  const isSuperAdmin = user?.role === ROLES.SUPER_ADMIN;
  const canRemoveAssignment = (item: Assignment) => canManage
    && (isSuperAdmin || Boolean(user?.departmentIds.includes(item.departmentId)));

  const loadDirectory = async (preserveCurrent = false) => {
    setLoading(!preserveCurrent);
    setError(null);
    if (!preserveCurrent) setProfiles([]);
    try {
      const [leadership, allDepartments, studentVolunteers] = await Promise.all([
        api.get<Array<{ id: string; user_id: string; full_name: string; email: string; user_status: string; role_code: string; role_name: string; department_id: string; department_name: string; mobile_number: string | null; volunteer_id: string | null; registration_number: string | null; course: string | null; batch_code: string | null; batch_name: string | null }>>('/convenors/leadership'),
        canManage ? api.get<Department[]>('/departments') : Promise.resolve([] as Department[]),
        canManage ? api.get<Volunteer[]>('/volunteers') : Promise.resolve([] as Volunteer[]),
      ]);
      const scope = isSuperAdmin ? allDepartments : allDepartments.filter((d) => d.isAssignedScope);
      setDepartments(scope);
      setVolunteers(studentVolunteers);
      setAssignment((current) => ({ ...current, departmentId: current.departmentId || scope[0]?.id || '' }));
      const grouped = new Map<string, ConvenorProfile>();
      leadership.forEach((source) => {
        const row: Assignment = { id: source.id, user_id: source.user_id, full_name: source.full_name, email: source.email, user_status: source.user_status,
          role_code: source.role_code, role_name: source.role_name, departmentId: source.department_id, departmentName: source.department_name, mobile_number: source.mobile_number };
        const profile = grouped.get(row.user_id) ?? {
          id: row.user_id, userId: row.user_id, name: row.full_name, email: row.email,
          phone: row.mobile_number, status: row.user_status, assignments: [],
          volunteer: source.volunteer_id ? { id: source.volunteer_id, user_id: row.user_id, full_name: row.full_name, email: row.email,
            registration_number: source.registration_number ?? '', course: source.course ?? '', batch_code: source.batch_code ?? '', department_id: source.department_id, department_name: source.department_name } : undefined,
        };
        profile.assignments.push(row);
        grouped.set(row.user_id, profile);
      });
      setProfiles([...grouped.values()].sort((a, b) => a.name.localeCompare(b.name)));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load the authorized leadership directory.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void loadDirectory(); }, [canManage, isSuperAdmin]);

  const loadContacts = async () => {
    const generation = ++contactRequestGeneration.current;
    try {
      const loaded = await api.get<DepartmentContact[]>(`/convenors${isSuperAdmin ? '?includeInactive=true' : ''}`);
      if (contactRequestGeneration.current === generation) setContacts(loaded);
    } catch (err) {
      if (contactRequestGeneration.current === generation) {
        setError(err instanceof ApiError ? err.message : 'Unable to load department contact cards.');
      }
    }
  };
  useEffect(() => {
    void loadContacts();
    return () => { contactRequestGeneration.current += 1; };
  }, [isSuperAdmin]);

  const openContact = (contact?: DepartmentContact) => {
    contactEditorGeneration.current += 1;
    setEditingContact(contact ?? null);
    setContactForm(contact
      ? { departmentId: contact.department_id, userId: contact.user_id ?? '', name: contact.name, designation: contact.designation, email: contact.email ?? '', phone: contact.phone ?? '', sortOrder: String(contact.sort_order) }
      : { departmentId: departments[0]?.id ?? '', userId: '', name: '', designation: '', email: '', phone: '', sortOrder: '0' });
    if (!contact) {
      setAccountsLoading(true);
      api.get<CoordinatorAccount[]>('/convenors/accounts')
        .then(setCoordinatorAccounts)
        .catch((err) => setError(err instanceof ApiError ? err.message : 'Unable to load coordinator accounts.'))
        .finally(() => setAccountsLoading(false));
    }
    setContactOpen(true);
  };
  const saveContact = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const editorGeneration = contactEditorGeneration.current;
    setSaving(true); setError(null);
    const form = new FormData();
    Object.entries(contactForm).forEach(([key, value]) => form.append(key, value));
    const photo = (event.currentTarget.elements.namedItem('contactPhoto') as HTMLInputElement)?.files?.[0];
    if (photo) form.append('photo', photo);
    try {
      if (editingContact) await apiRequest(`/convenors/${editingContact.id}`, { method: 'PATCH', body: form });
      else await api.post('/convenors', form);
      if (contactEditorGeneration.current === editorGeneration) setContactOpen(false);
      await loadContacts();
    } catch (err) { setError(err instanceof ApiError ? err.message : 'Unable to save department contact.'); }
    finally { setSaving(false); }
  };
  const removeContact = async (contact: DepartmentContact) => {
    if (!window.confirm(`Remove ${contact.name} from the ${contact.department_name} contact directory? This removes only the contact card; the coordinator account and department will remain.`)) return;
    setError(null);
    setSuccess(null);
    try {
      await api.delete(`/convenors/${contact.id}`);
      setContacts((current) => current.filter((item) => item.id !== contact.id));
      await loadContacts();
      setSuccess(`${contact.name} was removed from the ${contact.department_name} contact directory. Their account and department were not deleted.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to remove this contact.');
    }
  };

  const filteredProfiles = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return profiles;
    return profiles.filter((p) => [p.name, p.email, ...p.assignments.map((a) => a.departmentName), ...p.assignments.map((a) => designation(a.role_code))].some((s) => s.toLowerCase().includes(query)));
  }, [profiles, search]);

  const departmentGroups = useMemo(() => {
    const grouped = new Map<string, { departmentId: string; departmentName: string; profiles: Map<string, { profile: ConvenorProfile; assignments: Assignment[] }> }>();
    filteredProfiles.forEach((profile) => profile.assignments.forEach((assignment) => {
      const group = grouped.get(assignment.departmentId) ?? {
        departmentId: assignment.departmentId,
        departmentName: assignment.departmentName,
        profiles: new Map<string, { profile: ConvenorProfile; assignments: Assignment[] }>(),
      };
      const entry = group.profiles.get(profile.id) ?? { profile, assignments: [] };
      entry.assignments.push(assignment);
      group.profiles.set(profile.id, entry);
      grouped.set(assignment.departmentId, group);
    }));
    return [...grouped.values()]
      .map((group) => ({ ...group, profiles: [...group.profiles.values()] }))
      .sort((a, b) => a.departmentName.localeCompare(b.departmentName));
  }, [filteredProfiles]);

  const candidates = useMemo(() => volunteers.filter((v) => v.department_id === assignment.departmentId), [volunteers, assignment.departmentId]);

  const handleAssign = async (event: React.FormEvent) => {
    event.preventDefault();
    const volunteer = volunteers.find((v) => v.user_id === assignment.userId);
    if (!assignment.departmentId || (accountMode === 'existing' && !volunteer)) return;
    setSaving(true);
    setError(null);
    try {
      await api.post(`/departments/${assignment.departmentId}/assignments`, {
        email: accountMode === 'existing' ? volunteer!.email : newLeader.email,
        roleCode: assignment.roleCode,
        accountMode: accountMode === 'new' ? 'create' : 'existing',
        ...(accountMode === 'new' ? { fullName: newLeader.fullName, password: newLeader.password } : {}),
      });
      setAssignOpen(false);
      setAssignment((current) => ({ ...current, userId: '' }));
      setNewLeader({ fullName: '', email: '', password: '' });
      await loadDirectory();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to assign this existing volunteer.');
    } finally {
      setSaving(false);
    }
  };

  const handleRevoke = async (item: Assignment) => {
    if (!window.confirm(`Remove ${designation(item.role_code)} assignment for ${item.full_name} in ${item.departmentName}?`)) return;
    setRemovingAssignmentId(item.id);
    setError(null);
    setSuccess(null);
    try {
      await api.delete(`/departments/${item.departmentId}/assignments/${item.id}`);
      setProfiles((current) => current.flatMap((profile) => {
        if (profile.userId !== item.user_id) return [profile];
        const assignments = profile.assignments.filter((assignment) => assignment.id !== item.id);
        return assignments.length ? [{ ...profile, assignments }] : [];
      }));
      setSelected((current) => {
        if (!current || current.userId !== item.user_id) return current;
        const assignments = current.assignments.filter((assignment) => assignment.id !== item.id);
        return assignments.length ? { ...current, assignments } : null;
      });
      await loadDirectory(true);
      setSuccess(`${designation(item.role_code)} assignment for ${item.full_name} in ${item.departmentName} was removed. Their account was not deleted.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to remove this assignment.');
    } finally {
      setRemovingAssignmentId(null);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="YRC Convenors & Contact Directory"
        subtitle="Department contacts and student leadership assignments in your authorized scope."
        actions={canManage && departments.length > 0 ? <button type="button" onClick={() => setAssignOpen(true)} className={btnPrimaryCls}><Plus className="w-4 h-4" /> Add a leader account</button> : undefined}
      />

      <GlassCard>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display font-bold text-white">Department Contacts</h2>
            <p className="mt-1 text-xs text-zinc-400">Contact convenors across YRC departments.</p>
          </div>
          {canManage && <button type="button" onClick={() => openContact()} className={btnPrimaryCls}><Plus className="h-4 w-4" /> Add contact</button>}
        </div>
        {contacts.length === 0
          ? <p className="mt-4 text-sm text-zinc-500">No active department contact cards yet.</p>
          : <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {contacts.map((contact) => <div key={contact.id} className={`rounded-2xl border p-4 ${contact.is_active ? 'border-white/10 bg-white/[.03]' : 'border-amber-400/15 bg-amber-400/[.03]'}`}>
              <div className="flex items-start gap-3">
                <div className="grid h-12 w-12 shrink-0 place-items-center overflow-hidden rounded-xl border border-white/10 bg-white/[.05] text-sm font-semibold text-amber-200">
                  {contact.photo_mime_type ? <img src={`/api/v1/convenors/${contact.id}/photo?v=${encodeURIComponent(contact.updated_at)}`} alt="" className="h-full w-full object-cover" /> : contact.name.split(/\s+/).slice(0,2).map((part) => part[0]).join('').toUpperCase()}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="font-semibold text-white">{contact.name}</p>
                  <p className="text-xs text-amber-200">{contact.designation}</p>
                  <p className="mt-1 text-[11px] text-zinc-500">{contact.department_name}</p>
                  {contact.email && <a className="mt-2 block break-all text-xs text-zinc-300 hover:text-white" href={`mailto:${contact.email}`}>{contact.email}</a>}
                  {contact.phone && <div className="mt-2 flex flex-wrap gap-2 text-xs">
                    <a className="rounded-lg border border-white/10 px-2.5 py-1.5 text-zinc-200 hover:text-white" href={`tel:${contact.phone}`}>Call {contact.phone}</a>
                    <a className="rounded-lg border border-emerald-400/20 px-2.5 py-1.5 text-emerald-200 hover:text-white" href={`https://wa.me/${contact.phone.replace(/\D/g, '')}`} target="_blank" rel="noreferrer">WhatsApp</a>
                  </div>}
                </div>
              </div>
              {canManage && <div className="mt-3 flex gap-2 border-t border-white/[.06] pt-3">
                <button type="button" onClick={() => openContact(contact)} className={btnSecondaryCls}>Edit</button>
                <button type="button" onClick={() => void removeContact(contact)} className="rounded-xl border border-rose-400/25 bg-rose-400/[.06] px-3 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-400/15">Remove</button>
              </div>}
            </div>)}
          </div>}

        <div className="mt-6 border-t border-white/[.08] pt-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div><h3 className="font-display font-bold text-white">Student Convenors</h3><p className="mt-1 text-xs text-zinc-400">Current student leadership assignments appear here with their authorized Remove action.</p></div>
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search convenors, roles, departments" aria-label="Search convenors" className={`${inputCls} sm:max-w-sm`} />
          </div>
          {error && <div role="alert" className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200"><span>{error}</span><button type="button" onClick={() => { void loadDirectory(); void loadContacts(); }} className="underline underline-offset-2">Retry</button></div>}
          {success && <div role="status" className="mt-4 rounded-xl border border-emerald-400/20 bg-emerald-400/[.07] p-3 text-sm text-emerald-200">{success}</div>}
          <div className="mt-4 flex items-center gap-2 text-xs text-zinc-400"><Building2 className="h-4 w-4 text-amber-300" />{profiles.length} student convenors across {departmentGroups.length} departments</div>
          {loading ? <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-label="Loading convenors">{[0,1,2].map((i) => <div key={i} className="glass-panel h-52 animate-pulse rounded-2xl" />)}</div>
            : departmentGroups.length === 0 && !error ? <div className="mt-4 rounded-2xl border border-white/[.07] p-8 text-center"><div className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-2xl border border-white/10 bg-white/[.04] text-zinc-500"><UserRound className="h-5 w-5" /></div><h4 className="font-display text-lg font-semibold text-white">{search ? 'No matching convenors' : 'No student leadership assignments yet'}</h4><p className="mx-auto mt-2 max-w-lg text-sm text-zinc-400">{search ? 'Try a different name, designation or department.' : canManage ? 'Assign a volunteer to a Department Leader or Joint Secretary responsibility to publish their profile here.' : 'Current department assignments will appear here when they are made.'}</p>{canManage && !search && <Link to="/departments" className={`${btnSecondaryCls} mt-5`}>Open department governance</Link>}</div>
            : departmentGroups.length === 0 ? null
            : <div className="mt-4 space-y-6">{departmentGroups.map((group) => <section key={group.departmentId} aria-labelledby={`department-${group.departmentId}`}>
              <h4 id={`department-${group.departmentId}`} className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-[.14em] text-amber-200"><Building2 className="h-4 w-4" />{group.departmentName}</h4>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">{group.profiles.map(({ profile, assignments }) => <GlassCard key={`${group.departmentId}-${profile.id}`} className="group overflow-hidden p-0">
                <div className="h-1 bg-gradient-to-r from-[#C8102E] via-[#e84a5f] to-[#F59E0B]" />
                <div className="p-5 sm:p-6">
                  <div className="flex items-start justify-between gap-4">
                    <div className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl border border-white/10 bg-gradient-to-br from-white/[.12] to-white/[.03] font-display text-lg font-bold text-white shadow-inner" aria-label="No profile photograph provided">{profile.name.split(/\s+/).slice(0,2).map((s) => s[0]).join('').toUpperCase()}</div>
                    <StatusBadge status={profile.status} />
                  </div>
                  <h4 className="mt-4 font-display text-lg font-bold text-white">{profile.name}</h4>
                  <div className="mt-2 space-y-2">{assignments.map((assignment) => <div key={assignment.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[.07] bg-white/[.025] px-2.5 py-2"><p className="text-xs leading-relaxed text-amber-200">{designation(assignment.role_code)}</p>{canRemoveAssignment(assignment) && <button type="button" disabled={removingAssignmentId === assignment.id} onClick={() => void handleRevoke(assignment)} className="rounded-md border border-rose-400/30 bg-rose-400/[.08] px-3 py-1.5 text-xs font-semibold text-rose-100 hover:bg-rose-400/15 disabled:opacity-50" aria-label={`Remove ${designation(assignment.role_code)} assignment for ${assignment.full_name} in ${assignment.departmentName}`}>{removingAssignmentId === assignment.id ? 'Removing…' : 'Remove'}</button>}</div>)}</div>
                  <div className="mt-4 space-y-2 border-t border-white/[.08] pt-4">
                    <div className="flex items-center gap-2 text-xs text-zinc-300"><Building2 className="h-3.5 w-3.5 text-rose-300" />{group.departmentName}</div>
                    <a className="flex items-center gap-2 text-xs text-zinc-400 hover:text-white" href={`mailto:${profile.email}`}><Mail className="h-3.5 w-3.5" />{profile.email}</a>
                    {profile.phone && <a className="flex items-center gap-2 text-xs text-zinc-400 hover:text-white" href={`tel:${profile.phone}`}><Phone className="h-3.5 w-3.5" />{profile.phone}</a>}
                  </div>
                  <button type="button" onClick={() => setSelected(profile)} className={`${btnSecondaryCls} mt-5 w-full py-2 text-xs`}>View leadership profile</button>
                </div>
              </GlassCard>)}</div>
            </section>)}</div>}
        </div>
      </GlassCard>

      <Modal open={Boolean(selected)} onClose={() => setSelected(null)} title="Leadership profile">
        {selected && <div className="space-y-5">
          <div className="flex items-center gap-4"><div className="grid h-16 w-16 place-items-center rounded-2xl border border-white/10 bg-white/[.05] font-display text-xl font-bold text-white">{selected.name.split(/\s+/).slice(0,2).map((s) => s[0]).join('').toUpperCase()}</div><div><h3 className="font-display text-xl font-bold text-white">{selected.name}</h3><p className="mt-1 text-sm text-amber-200">{selected.assignments.map((a) => designation(a.role_code)).join(' · ')}</p></div></div>
          <div className="grid gap-3 sm:grid-cols-2"><div className="rounded-xl border border-white/[.08] bg-white/[.025] p-3"><p className="text-[10px] uppercase tracking-widest text-zinc-500">Email</p><a href={`mailto:${selected.email}`} className="mt-1 block break-all text-sm text-zinc-200">{selected.email}</a></div>{selected.phone && <div className="rounded-xl border border-white/[.08] bg-white/[.025] p-3"><p className="text-[10px] uppercase tracking-widest text-zinc-500">Phone</p><a href={`tel:${selected.phone}`} className="mt-1 block text-sm text-zinc-200">{selected.phone}</a></div>}<div className="rounded-xl border border-white/[.08] bg-white/[.025] p-3"><p className="text-[10px] uppercase tracking-widest text-zinc-500">Account status</p><div className="mt-1"><StatusBadge status={selected.status} /></div></div>
            {selected.volunteer && <><div className="rounded-xl border border-white/[.08] bg-white/[.025] p-3"><p className="text-[10px] uppercase tracking-widest text-zinc-500">Academic batch</p><p className="mt-1 text-sm text-zinc-200">{selected.volunteer.batch_code} · {selected.volunteer.course}</p></div><div className="rounded-xl border border-white/[.08] bg-white/[.025] p-3"><p className="text-[10px] uppercase tracking-widest text-zinc-500">Registration number</p><p className="mt-1 font-mono text-sm text-zinc-200">{selected.volunteer.registration_number}</p></div></>}</div>
          <div><p className="mb-2 text-[10px] font-semibold uppercase tracking-widest text-zinc-500">Responsibilities</p><div className="space-y-2">{selected.assignments.map((item) => <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[.08] bg-white/[.025] p-3"><div><p className="text-sm font-medium text-white">{designation(item.role_code)}</p><p className="mt-1 text-xs text-zinc-400">{item.departmentName}</p></div></div>)}</div></div>
        </div>}
      </Modal>

      <Modal open={assignOpen} onClose={() => setAssignOpen(false)} title="Add a department leader">
        <form onSubmit={handleAssign} className="space-y-4">
          <p className="text-sm leading-relaxed text-zinc-400">Create a leader account or assign an existing volunteer to a department leadership role.</p>
          <div><label className="mb-1.5 block text-xs font-medium text-zinc-300">Department</label><DepartmentPicker options={departments} value={assignment.departmentId} onChange={(departmentId) => setAssignment({ ...assignment, departmentId, userId: '' })} placeholder="Type a department" ariaLabel="Convenor assignment department" /></div>
          <div className="grid grid-cols-2 gap-2 rounded-xl border border-white/10 bg-black/20 p-1">
            <button type="button" onClick={() => setAccountMode('new')} className={`rounded-lg px-3 py-2 text-xs font-medium ${accountMode === 'new' ? 'bg-[#C8102E]/25 text-white' : 'text-zinc-400 hover:text-white'}`}>Create leader account</button>
            <button type="button" onClick={() => setAccountMode('existing')} className={`rounded-lg px-3 py-2 text-xs font-medium ${accountMode === 'existing' ? 'bg-[#C8102E]/25 text-white' : 'text-zinc-400 hover:text-white'}`}>Use existing volunteer</button>
          </div>
          {accountMode === 'existing' ? <div><label className="mb-1.5 block text-xs font-medium text-zinc-300">Existing volunteer</label><select required value={assignment.userId} onChange={(e) => setAssignment({ ...assignment, userId: e.target.value })} className={inputCls}><option value="">Select a student</option>{candidates.map((v) => <option key={v.user_id} value={v.user_id}>{v.full_name} · {v.registration_number}</option>)}</select>{candidates.length === 0 && <p className="mt-1.5 text-xs text-zinc-500">No volunteers are available in this department scope.</p>}</div> : <>
            <input required minLength={2} maxLength={150} autoComplete="name" placeholder="Leader full name" value={newLeader.fullName} onChange={(e) => setNewLeader({ ...newLeader, fullName: e.target.value })} className={inputCls} />
            <input required type="email" autoComplete="email" placeholder="Leader email address" value={newLeader.email} onChange={(e) => setNewLeader({ ...newLeader, email: e.target.value })} className={inputCls} />
            <input required type="password" minLength={8} maxLength={128} autoComplete="new-password" placeholder="Temporary password (min 8 chars)" value={newLeader.password} onChange={(e) => setNewLeader({ ...newLeader, password: e.target.value })} className={inputCls} />
          </>}
          <div><label className="mb-1.5 block text-xs font-medium text-zinc-300">Designation</label><select value={assignment.roleCode} onChange={(e) => setAssignment({ ...assignment, roleCode: e.target.value as typeof assignment.roleCode })} className={inputCls}><option value={ROLES.DEPARTMENT_LEADER}>Department Leader</option><option value={ROLES.JOINT_SECRETARY}>Department Joint Secretary</option></select><p className="mt-1.5 text-xs text-zinc-500">These are the student leadership designations supported by the current API.</p></div>
          <button type="submit" disabled={saving || !assignment.departmentId || (accountMode === 'existing' && !assignment.userId)} className={`${btnPrimaryCls} w-full`}>{saving ? 'Saving assignment…' : accountMode === 'new' ? 'Create leader account' : 'Assign responsibility'}</button>
        </form>
      </Modal>

      <Modal open={contactOpen} onClose={() => { contactEditorGeneration.current += 1; setContactOpen(false); }} title={editingContact ? 'Edit department contact' : 'Add department contact'}>
        <form onSubmit={saveContact} className="space-y-3">
          {!editingContact && <label className="block text-xs text-zinc-400">Department<select required value={contactForm.departmentId} onChange={(e) => setContactForm({ ...contactForm, departmentId: e.target.value, userId: '' })} className={`${inputCls} mt-1`}>{departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>}
          {!editingContact && <label className="block text-xs text-zinc-400">Coordinator account (optional)<select value={contactForm.userId} onChange={(e) => { const account = coordinatorAccounts.find((item) => item.id === e.target.value); setContactForm({ ...contactForm, userId: e.target.value, ...(account ? { name: account.full_name, designation: account.role_name, email: account.email, phone: account.mobile_number ?? '' } : { name: '', designation: '', email: '', phone: '' }) }); }} className={`${inputCls} mt-1`} disabled={accountsLoading}><option value="">Create a manual contact</option>{coordinatorAccounts.filter((a) => a.department_id === contactForm.departmentId && !contacts.some((c) => c.user_id === a.id && c.department_id === a.department_id)).map((a) => <option key={a.id} value={a.id}>{a.full_name} — {a.role_name} · {a.department_name}</option>)}</select>{accountsLoading && <span className="mt-1 block text-[11px] text-zinc-500">Loading coordinator accounts…</span>}{!accountsLoading && coordinatorAccounts.filter((a) => a.department_id === contactForm.departmentId && !contacts.some((c) => c.user_id === a.id && c.department_id === a.department_id)).length === 0 && <span className="mt-1 block text-[11px] text-zinc-500">No unlinked coordinator accounts are available for this department.</span>}</label>}
          <input required minLength={2} maxLength={150} placeholder="Full name" value={contactForm.name} onChange={(e) => setContactForm({ ...contactForm, name: e.target.value })} className={inputCls} readOnly={Boolean(contactForm.userId)} />
          <input required minLength={2} maxLength={120} placeholder="Designation / role" value={contactForm.designation} onChange={(e) => setContactForm({ ...contactForm, designation: e.target.value })} className={inputCls} />
          <input type="email" placeholder="Email (optional)" value={contactForm.email} onChange={(e) => setContactForm({ ...contactForm, email: e.target.value })} className={inputCls} readOnly={Boolean(contactForm.userId)} />
          <label className="block text-xs text-zinc-400">Department contact phone (optional)<input type="tel" maxLength={40} placeholder="Add a phone number for this directory contact" value={contactForm.phone} onChange={(e) => setContactForm({ ...contactForm, phone: e.target.value })} className={`${inputCls} mt-1`} />{contactForm.userId && <span className="mt-1 block text-[11px] text-zinc-500">This number is saved on the contact card only; it does not change the account phone number.</span>}</label>
          <label className="block text-xs text-zinc-400">Profile photo (PNG/JPEG, max 1 MB)<input name="contactPhoto" type="file" accept="image/png,image/jpeg" className={`${inputCls} mt-1`} /></label>
          <button type="submit" disabled={saving} className={`${btnPrimaryCls} w-full`}>{saving ? 'Saving…' : editingContact ? 'Save changes' : 'Add contact'}</button>
        </form>
      </Modal>
    </div>
  );
}
