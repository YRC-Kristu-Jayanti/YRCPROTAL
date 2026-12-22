import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarDays, MapPin, Plus, Tag } from 'lucide-react';
import { PERMISSIONS } from '@yrc/shared';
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

export function EventsPage() {
  const { hasPermission } = useAuth();
  const [events, setEvents] = useState<any[]>([]);
  const [categories, setCategories] = useState<any[]>([]);
  const [applicableBatches, setApplicableBatches] = useState<any[]>([]);
  const [previewedSelection, setPreviewedSelection] = useState<string | null>(null);
  const [departments, setDepartments] = useState<any[]>([]);
  const [filterCat, setFilterCat] = useState('');
  const [filterStatus, setFilterStatus] = useState('');

  const [createOpen, setCreateOpen] = useState(false);
  const [catOpen, setCatOpen] = useState(false);
  const [newCategory, setNewCategory] = useState({ name: '', description: '' });
  const [error, setError] = useState<string | null>(null);

  const [form, setForm] = useState({
    title: '',
    description: '',
    categoryId: '',
    departmentId: '',
    eventDate: '',
    location: 'KJU Main Auditorium / Campus Ground',
    isCompulsory: false,
    creditsWeight: 1,
    status: 'PUBLISHED',
    semesterApplicability: 'ALL' as 'ODD' | 'EVEN' | 'ALL',
  });

  const load = () => {
    const q = new URLSearchParams();
    if (filterCat) q.set('categoryId', filterCat);
    if (filterStatus) q.set('status', filterStatus);
    api.get<any[]>(`/events?${q.toString()}`).then(setEvents);
  };

  const canCreate =
    hasPermission(PERMISSIONS.EVENTS_CREATE_UNIVERSITY) ||
    hasPermission(PERMISSIONS.EVENTS_CREATE_DEPARTMENT);

  useEffect(() => {
    Promise.all([
      api.get<any[]>('/events/categories'),
      api.get<any[]>('/departments'),
    ]).then(([cats, depts]) => {
      setCategories(cats);
      setDepartments(depts.filter((department) => department.status === 'ACTIVE'));
      setForm((f) => ({
        ...f,
        categoryId: cats[0]?.id ?? '',
        eventDate: new Date().toISOString().slice(0, 16),
      }));
    });
  }, []);

  useEffect(() => {
    load();
  }, [filterCat, filterStatus]);

  useEffect(() => {
    setApplicableBatches([]);
    setPreviewedSelection(null);
    setError(null);
    if (!canCreate) return;
    let active = true;
    const applicability = form.semesterApplicability;
    const previewKey = `${applicability}:${form.departmentId}`;
    const query = new URLSearchParams({ applicability });
    if (form.departmentId) query.set('departmentId', form.departmentId);
    api.get<any[]>(`/events/semester-applicability?${query.toString()}`)
      .then((rows) => {
        if (!active) return;
        setApplicableBatches(rows);
        setPreviewedSelection(previewKey);
      })
      .catch((err: unknown) => active && setError(err instanceof ApiError ? err.message : 'Unable to preview applicable batches.'));
    return () => { active = false; };
  }, [form.semesterApplicability, form.departmentId, canCreate]);

  const handleCreateEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (previewedSelection !== `${form.semesterApplicability}:${form.departmentId}` || applicableBatches.length === 0) return;
    setError(null);
    try {
      await api.post('/events', {
        ...form,
        departmentId: form.departmentId || null,
        eventDate: new Date(form.eventDate).toISOString(),
        creditsWeight: Number(form.creditsWeight),
      });
      setCreateOpen(false);
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create event.');
    }
  };

  const handleCreateCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const created = await api.post('/events/categories', newCategory);
      setCategories((c) => [...c, created]);
      setNewCategory({ name: '', description: '' });
      setCatOpen(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to add category.');
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="YRC Events & Campaigns"
        subtitle="Create events for the current odd, even, or all active admission batches"
        actions={
          <>
            {hasPermission(PERMISSIONS.EVENTS_MANAGE_CATEGORIES) && (
              <button type="button" onClick={() => setCatOpen(true)} className={btnSecondaryCls}>
                <Tag className="w-4 h-4" /> Add Category
              </button>
            )}
            {canCreate && (
              <button type="button" onClick={() => setCreateOpen(true)} className={btnPrimaryCls}>
                <Plus className="w-4 h-4" /> Create Event
              </button>
            )}
          </>
        }
      />

      {error && (
        <div className="rounded-xl bg-rose-500/15 border border-rose-500/30 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      <GlassCard className="flex flex-wrap gap-3">
        <select value={filterCat} onChange={(e) => setFilterCat(e.target.value)} className={`${inputCls} max-w-xs`}>
          <option value="" className="bg-zinc-900">All Event Categories</option>
          {categories.map((c) => (
            <option key={c.id} value={c.id} className="bg-zinc-900">{c.name}</option>
          ))}
        </select>
        <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className={`${inputCls} max-w-xs`}>
          <option value="" className="bg-zinc-900">All Statuses</option>
          <option value="PUBLISHED" className="bg-zinc-900">Published</option>
          <option value="DRAFT" className="bg-zinc-900">Draft</option>
          <option value="COMPLETED" className="bg-zinc-900">Completed</option>
        </select>
      </GlassCard>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {events.length === 0 ? (
          <GlassCard className="md:col-span-2 xl:col-span-3 text-center py-10 text-zinc-500">
            No YRC events found matching the selected filters.
          </GlassCard>
        ) : (
          events.map((ev) => (
            <GlassCard key={ev.id} className="flex flex-col justify-between gap-4">
              <div>
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                    {ev.category_name}
                  </span>
                  <StatusBadge status={ev.status} />
                </div>
                <h3 className="font-display font-bold text-lg text-white mt-1">{ev.title}</h3>
                <p className="mt-1 text-[11px] font-semibold uppercase tracking-wide text-rose-200">{ev.semester_applicability === 'CUSTOM' ? 'Legacy batch mapping' : `${ev.semester_applicability ?? 'ALL'} semester applicability`}</p>
                <p className="text-xs text-zinc-400 mt-1.5 line-clamp-2">{ev.description}</p>
                <div className="mt-3 space-y-1 text-xs text-zinc-300">
                  <p className="flex items-center gap-1.5">
                    <CalendarDays className="w-3.5 h-3.5 text-[#FB7185]" />
                    {new Date(ev.event_date).toLocaleString()}
                  </p>
                  <p className="flex items-center gap-1.5">
                    <MapPin className="w-3.5 h-3.5 text-amber-400" />
                    {ev.location}
                  </p>
                </div>

                {/* Batch-Relative Semester Tags */}
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {(ev.batch_semester_mappings ?? []).map((m: any) => (
                    <span
                      key={m.batchId}
                      className="px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/10 text-[10px] font-mono text-zinc-300"
                    >
                      {m.batchCode} Batch → {m.semesterLabel}
                    </span>
                  ))}
                </div>
              </div>

              <div className="pt-3 border-t border-white/10 flex items-center justify-between text-xs">
                <span className="text-zinc-400 font-mono">
                  {ev.registered_count} reg • {ev.attendance_count} present
                </span>
                <Link to={`/events/${ev.id}`} className="font-semibold text-[#FB7185] hover:underline">
                  Manage / Details →
                </Link>
              </div>
            </GlassCard>
          ))
        )}
      </div>

      {/* Create Event Modal */}
      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="Create YRC Event" maxWidth="max-w-2xl">
        <form onSubmit={handleCreateEvent} className="space-y-4">
          {error && <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/15 p-3 text-xs text-rose-200">{error}</div>}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-xs text-zinc-300 mb-1">Event Title *</label>
              <input required value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Annual Blood Donation Camp 2026" className={inputCls} />
            </div>
            <div>
              <label className="block text-xs text-zinc-300 mb-1">Category *</label>
              <select value={form.categoryId} onChange={(e) => setForm({ ...form, categoryId: e.target.value })} className={inputCls}>
                {categories.map((c) => <option key={c.id} value={c.id} className="bg-zinc-900">{c.name}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs text-zinc-300 mb-1">Scope</label>
              <DepartmentPicker
                options={departments.filter((d) => d.total_volunteers !== undefined)}
                value={form.departmentId}
                onChange={(departmentId) => setForm({ ...form, departmentId })}
                placeholder={hasPermission(PERMISSIONS.EVENTS_CREATE_UNIVERSITY) ? 'University-wide · type to choose a department' : 'Type a department'}
                required={!hasPermission(PERMISSIONS.EVENTS_CREATE_UNIVERSITY)}
                ariaLabel="Event department scope"
              />
              <p className="mt-1.5 text-[10px] text-zinc-500">Type to search active departments. Leave blank for a university-wide event.</p>
            </div>
            <div>
              <label className="block text-xs text-zinc-300 mb-1">Event Date & Time *</label>
              <input type="datetime-local" required value={form.eventDate} onChange={(e) => setForm({ ...form, eventDate: e.target.value })} className={inputCls} />
            </div>
            <div>
              <label className="block text-xs text-zinc-300 mb-1">Location *</label>
              <input required value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} className={inputCls} />
            </div>
            <div>
              <label className="block text-xs text-zinc-300 mb-1">Publish Status</label>
              <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })} className={inputCls}>
                <option value="PUBLISHED" className="bg-zinc-900">Published Immediately</option>
                <option value="DRAFT" className="bg-zinc-900">Save as Draft</option>
              </select>
            </div>
            <label className="flex items-center gap-2 text-xs text-zinc-200 pt-5 cursor-pointer">
              <input type="checkbox" checked={form.isCompulsory} onChange={(e) => setForm({ ...form, isCompulsory: e.target.checked })} className="accent-[#C8102E]" />
              Compulsory for mapped cohorts
            </label>
          </div>

          <div>
            <label className="mb-1 block text-xs text-zinc-300">Semester Applicability *</label>
            <select required value={form.semesterApplicability} onChange={(e) => setForm({ ...form, semesterApplicability: e.target.value as 'ODD' | 'EVEN' | 'ALL' })} className={inputCls}>
              <option value="ODD" className="bg-zinc-900">Odd Semester (1, 3, 5)</option>
              <option value="EVEN" className="bg-zinc-900">Even Semester (2, 4, 6)</option>
              <option value="ALL" className="bg-zinc-900">All Semesters (1–6)</option>
            </select>
          </div>

          <div>
            <label className="block text-xs text-zinc-300 mb-1">Description *</label>
            <textarea required rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} className={inputCls} />
          </div>

          <div className="rounded-xl border border-white/10 bg-white/[0.04] p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-bold text-amber-300">Automatically included active batches</p>
              <span className="text-[10px] text-zinc-500">Semester at event assignment</span>
            </div>
            {applicableBatches.length ? applicableBatches.map((batch) => (
              <div key={batch.batch_id} className="flex items-center justify-between gap-3 border-b border-white/[0.06] py-2 last:border-0">
                <span className="text-xs font-medium text-white">{batch.batch_name}</span>
                <span className="rounded-md border border-[#C8102E]/25 bg-[#C8102E]/10 px-2 py-1 text-[11px] text-rose-200">Semester {batch.semester_number}</span>
              </div>
            )) : <p className="py-2 text-xs text-zinc-400">No active batches currently match this applicability.</p>}
          </div>

          <button type="submit" disabled={previewedSelection !== `${form.semesterApplicability}:${form.departmentId}` || !applicableBatches.length} className={`${btnPrimaryCls} w-full disabled:cursor-not-allowed disabled:opacity-50`}>
            Save Event & Applicability
          </button>
        </form>
      </Modal>

      {/* Add Dynamic Category Modal */}
      <Modal open={catOpen} onClose={() => setCatOpen(false)} title="Add Event Category">
        <form onSubmit={handleCreateCategory} className="space-y-3">
          <input required placeholder="Category Name *" value={newCategory.name} onChange={(e) => setNewCategory({ ...newCategory, name: e.target.value })} className={inputCls} />
          <textarea placeholder="Description" rows={3} value={newCategory.description} onChange={(e) => setNewCategory({ ...newCategory, description: e.target.value })} className={inputCls} />
          <button type="submit" className={`${btnPrimaryCls} w-full`}>Create Category</button>
        </form>
      </Modal>
    </div>
  );
}
