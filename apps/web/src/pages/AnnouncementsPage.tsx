import React, { useEffect, useState } from 'react';
import { Bell, Check, Plus, Trash2 } from 'lucide-react';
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

export function AnnouncementsPage() {
  const { user, hasPermission } = useAuth();
  const [announcements, setAnnouncements] = useState<any[]>([]);
  const [departments, setDepartments] = useState<any[]>([]);
  const [batches, setBatches] = useState<any[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canPublishUni = hasPermission(PERMISSIONS.ANNOUNCEMENTS_PUBLISH_UNIVERSITY);
  const canPublishDept = hasPermission(PERMISSIONS.ANNOUNCEMENTS_PUBLISH_DEPARTMENT);
  const canPublish = canPublishUni || canPublishDept;

  const [form, setForm] = useState({
    title: '',
    content: '',
    scope: canPublishUni ? 'UNIVERSITY' : 'DEPARTMENT',
    departmentIds: [] as string[],
    batchIds: [] as string[],
    expiresAt: '',
  });

  const load = () => {
    api.get<any[]>('/announcements?includeAll=true').then(setAnnouncements);
  };

  useEffect(() => {
    load();
    if (canPublish) {
      api.get<any[]>('/departments').then((depts) => {
        const scoped = depts.filter((d) => d.status === 'ACTIVE' && d.total_volunteers !== undefined);
        setDepartments(scoped);
        setForm((current) => ({
          ...current,
          departmentIds: current.departmentIds.length > 0 ? current.departmentIds : scoped[0] ? [scoped[0].id] : [],
        }));
      });
      api.get<{ batches: any[] }>('/batches').then((b) => setBatches(b.batches));
    }
  }, [canPublish]);

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api.post('/announcements', {
        title: form.title,
        content: form.content,
        scope: form.scope,
        departmentIds: form.scope === 'DEPARTMENT' ? form.departmentIds : [],
        batchIds: form.scope === 'BATCH' ? form.batchIds : [],
        expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null,
      });
      setCreateOpen(false);
      setForm({ ...form, title: '', content: '' });
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to publish announcement.');
    }
  };

  const markRead = async (id: string) => {
    await api.post(`/announcements/${id}/read`);
    load();
  };

  const handleDelete = async (id: string) => {
    await api.delete(`/announcements/${id}`);
    load();
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Announcements & Notices"
        subtitle="University, department, batch, and event-level YRC communications"
        actions={
          canPublish && (
            <button type="button" onClick={() => setCreateOpen(true)} className={btnPrimaryCls}>
              <Plus className="w-4 h-4" /> Publish Announcement
            </button>
          )
        }
      />

      {error && (
        <div className="rounded-xl bg-rose-500/15 border border-rose-500/30 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      <div className="space-y-3">
        {announcements.length === 0 ? (
          <GlassCard className="text-center py-10 text-zinc-500">
            No announcements available right now.
          </GlassCard>
        ) : (
          announcements.map((a) => (
            <GlassCard key={a.id} className={a.is_read ? 'opacity-80' : 'border-[#C8102E]/40'}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Bell className={`w-4 h-4 ${a.is_read ? 'text-zinc-500' : 'text-[#FB7185]'}`} />
                    <h3 className="font-display font-bold text-white text-base">{a.title}</h3>
                    <StatusBadge status={a.scope} />
                    {!a.is_read && (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#C8102E] text-white">
                        UNREAD
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-zinc-300 leading-relaxed pt-1">{a.content}</p>
                  <p className="text-[11px] text-zinc-500 pt-1">
                    Posted by {a.author_name ?? 'YRC Office'} ({a.author_role ?? 'Admin'}) •{' '}
                    {new Date(a.scheduled_at).toLocaleString()}
                    {a.expires_at ? ` • Expires ${new Date(a.expires_at).toLocaleDateString()}` : ''}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  {!a.is_read && (
                    <button type="button" onClick={() => markRead(a.id)} className={`${btnSecondaryCls} py-1.5 px-3 text-xs`}>
                      <Check className="w-3.5 h-3.5" /> Mark Read
                    </button>
                  )}
                  {canPublish && (user?.role === 'SUPER_ADMIN' || a.created_by === user?.id) && (
                    <button
                      type="button"
                      onClick={() => handleDelete(a.id)}
                      className="p-2 rounded-lg text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10"
                      title="Delete announcement"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>
            </GlassCard>
          ))
        )}
      </div>

      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="Publish YRC Announcement">
        <form onSubmit={handlePublish} className="space-y-3">
          <div>
            <label className="block text-xs text-zinc-300 mb-1">Title *</label>
            <input required value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} className={inputCls} />
          </div>
          <div>
            <label className="block text-xs text-zinc-300 mb-1">Target Scope *</label>
            <select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })} className={inputCls}>
              {canPublishUni && <option value="UNIVERSITY" className="bg-zinc-900">University-Wide (All KJU)</option>}
              <option value="DEPARTMENT" className="bg-zinc-900">Department-Specific</option>
              {canPublishUni && <option value="BATCH" className="bg-zinc-900">Batch-Specific</option>}
            </select>
          </div>
          {form.scope === 'DEPARTMENT' && departments.length > 0 && (
            <div>
              <label className="block text-xs text-zinc-300 mb-1">Target Department</label>
              <DepartmentPicker
                options={departments}
                value={form.departmentIds[0] ?? ''}
                onChange={(departmentId) => setForm({ ...form, departmentIds: departmentId ? [departmentId] : [] })}
                placeholder="Type to search departments"
                ariaLabel="Announcement department"
              />
            </div>
          )}
          {form.scope === 'BATCH' && batches.length > 0 && (
            <div>
              <label className="block text-xs text-zinc-300 mb-1">Target Batch</label>
              <select
                value={form.batchIds[0] ?? batches[0]?.id ?? ''}
                onChange={(e) => setForm({ ...form, batchIds: [e.target.value] })}
                className={inputCls}
              >
                {batches.map((b) => <option key={b.id} value={b.id} className="bg-zinc-900">{b.name}</option>)}
              </select>
            </div>
          )}
          <div>
            <label className="block text-xs text-zinc-300 mb-1">Content *</label>
            <textarea required rows={4} value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} className={inputCls} />
          </div>
          <div>
            <label className="block text-xs text-zinc-300 mb-1">Expiry Date (optional)</label>
            <input type="datetime-local" value={form.expiresAt} onChange={(e) => setForm({ ...form, expiresAt: e.target.value })} className={inputCls} />
          </div>
          <button type="submit" className={`${btnPrimaryCls} w-full`}>Publish Announcement</button>
        </form>
      </Modal>
    </div>
  );
}
