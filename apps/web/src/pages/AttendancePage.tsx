import React, { useEffect, useState } from 'react';
import { ClipboardCheck, Edit3, Plus } from 'lucide-react';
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

export function AttendancePage() {
  const { hasPermission } = useAuth();
  const [records, setRecords] = useState<any[]>([]);
  const [events, setEvents] = useState<any[]>([]);
  const [volunteers, setVolunteers] = useState<any[]>([]);
  const [selectedEventId, setSelectedEventId] = useState('');

  const [manualOpen, setManualOpen] = useState(false);
  const [manualForm, setManualForm] = useState({ eventId: '', volunteerId: '', status: 'PRESENT', notes: '' });
  const [correctTarget, setCorrectTarget] = useState<any | null>(null);
  const [correctForm, setCorrectForm] = useState({ status: 'REVOKED', reason: '' });
  const [error, setError] = useState<string | null>(null);

  const canManual = hasPermission(PERMISSIONS.ATTENDANCE_MANUAL_MARK);
  const canCorrect = hasPermission(PERMISSIONS.ATTENDANCE_CORRECT_AUDIT);

  const loadRecords = () => {
    const q = selectedEventId ? `?eventId=${selectedEventId}` : '';
    api.get<any[]>(`/attendance${q}`).then(setRecords);
  };

  useEffect(() => {
    api.get<any[]>('/events').then((evs) => {
      setEvents(evs);
      if (evs[0]) setManualForm((f) => ({ ...f, eventId: evs[0].id }));
    });
    if (canManual) {
      api.get<any[]>('/volunteers?status=ACTIVE').then((vols) => {
        setVolunteers(vols);
        if (vols[0]) setManualForm((f) => ({ ...f, volunteerId: vols[0].id }));
      });
    }
  }, [canManual]);

  useEffect(() => {
    loadRecords();
  }, [selectedEventId]);

  const handleManualMark = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api.post('/attendance/manual', manualForm);
      setManualOpen(false);
      loadRecords();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Manual attendance failed.');
    }
  };

  const handleCorrect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!correctTarget) return;
    setError(null);
    try {
      await api.patch(`/attendance/${correctTarget.id}`, correctForm);
      setCorrectTarget(null);
      setCorrectForm({ status: 'REVOKED', reason: '' });
      loadRecords();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Correction failed.');
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Attendance Ledger"
        subtitle="Verified QR and manual coordinator attendance records with batch-semester crediting"
        actions={
          canManual && (
            <button type="button" onClick={() => setManualOpen(true)} className={btnPrimaryCls}>
              <Plus className="w-4 h-4" /> Manual Attendance Fallback
            </button>
          )
        }
      />

      {error && (
        <div className="rounded-xl bg-rose-500/15 border border-rose-500/30 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      <GlassCard className="flex flex-wrap items-center gap-3">
        <ClipboardCheck className="w-4 h-4 text-[#FB7185]" />
        <select
          value={selectedEventId}
          onChange={(e) => setSelectedEventId(e.target.value)}
          className={`${inputCls} max-w-sm`}
        >
          <option value="" className="bg-zinc-900">All Events</option>
          {events.map((ev) => (
            <option key={ev.id} value={ev.id} className="bg-zinc-900">
              {ev.title} ({new Date(ev.event_date).toLocaleDateString()})
            </option>
          ))}
        </select>
      </GlassCard>

      <GlassCard className="overflow-hidden p-0">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-white/[0.04] text-zinc-400 uppercase tracking-wider border-b border-white/10">
              <tr>
                <th className="px-4 py-3">Volunteer</th>
                <th className="px-4 py-3">Department</th>
                <th className="px-4 py-3">Event</th>
                <th className="px-4 py-3">Credited Sem</th>
                <th className="px-4 py-3">Method</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Verified By</th>
                {canCorrect && <th className="px-4 py-3 text-right">Audit</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {records.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-zinc-500">
                    No attendance records found.
                  </td>
                </tr>
              ) : (
                records.map((r) => (
                  <tr key={r.id} className="hover:bg-white/[0.03]">
                    <td className="px-4 py-3">
                      <p className="font-medium text-white">{r.volunteer_name}</p>
                      <p className="font-mono text-amber-300">{r.registration_number}</p>
                    </td>
                    <td className="px-4 py-3 text-zinc-300">{r.department_name}</td>
                    <td className="px-4 py-3">
                      <p className="text-white">{r.event_title}</p>
                      <p className="text-zinc-500">{r.category_name}</p>
                    </td>
                    <td className="px-4 py-3 font-mono text-zinc-300">
                      {r.batch_code} • {r.semester_label}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={r.method} />
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={r.status} />
                    </td>
                    <td className="px-4 py-3 text-zinc-400">{r.marked_by_name ?? 'Deleted account'}</td>
                    {canCorrect && (
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setCorrectTarget(r);
                            setCorrectForm({ status: r.status === 'REVOKED' ? 'PRESENT' : 'REVOKED', reason: '' });
                          }}
                          className={`${btnSecondaryCls} py-1 px-2.5 text-xs`}
                        >
                          <Edit3 className="w-3 h-3" /> Correct
                        </button>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </GlassCard>

      <Modal open={manualOpen} onClose={() => setManualOpen(false)} title="Authorized Manual Attendance Entry">
        <form onSubmit={handleManualMark} className="space-y-3">
          <div>
            <label className="block text-xs text-zinc-300 mb-1">Event *</label>
            <select value={manualForm.eventId} onChange={(e) => setManualForm({ ...manualForm, eventId: e.target.value })} className={inputCls}>
              {events.filter((e) => ['PUBLISHED', 'COMPLETED'].includes(e.status)).map((ev) => (
                <option key={ev.id} value={ev.id} className="bg-zinc-900">{ev.title}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs text-zinc-300 mb-1">Volunteer *</label>
            <select value={manualForm.volunteerId} onChange={(e) => setManualForm({ ...manualForm, volunteerId: e.target.value })} className={inputCls}>
              {volunteers.map((v) => (
                <option key={v.id} value={v.id} className="bg-zinc-900">
                  {v.registration_number} — {v.full_name} ({v.department_code})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs text-zinc-300 mb-1">Attendance Status</label>
            <select value={manualForm.status} onChange={(e) => setManualForm({ ...manualForm, status: e.target.value })} className={inputCls}>
              <option value="PRESENT" className="bg-zinc-900">Present</option>
              <option value="EXCUSED" className="bg-zinc-900">Excused (Approved)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-zinc-300 mb-1">Coordinator Audit Note</label>
            <input value={manualForm.notes} onChange={(e) => setManualForm({ ...manualForm, notes: e.target.value })} placeholder="Reason for manual fallback" className={inputCls} />
          </div>
          <button type="submit" className={`${btnPrimaryCls} w-full`}>Mark Attendance</button>
        </form>
      </Modal>

      <Modal open={Boolean(correctTarget)} onClose={() => setCorrectTarget(null)} title="Audited Attendance Correction">
        {correctTarget && (
          <form onSubmit={handleCorrect} className="space-y-4">
            <p className="text-xs text-zinc-300">
              Updating attendance for <strong>{correctTarget.volunteer_name}</strong> ({correctTarget.registration_number}) on <strong>{correctTarget.event_title}</strong>. An immutable audit entry will be recorded.
            </p>
            <select value={correctForm.status} onChange={(e) => setCorrectForm({ ...correctForm, status: e.target.value })} className={inputCls}>
              <option value="PRESENT" className="bg-zinc-900">PRESENT</option>
              <option value="EXCUSED" className="bg-zinc-900">EXCUSED</option>
              <option value="REVOKED" className="bg-zinc-900">REVOKED</option>
            </select>
            <textarea
              required
              minLength={5}
              rows={3}
              value={correctForm.reason}
              onChange={(e) => setCorrectForm({ ...correctForm, reason: e.target.value })}
              placeholder="Mandatory audit reason (min 5 characters)..."
              className={inputCls}
            />
            <button type="submit" className={`${btnPrimaryCls} w-full`}>Save Audited Correction</button>
          </form>
        )}
      </Modal>
    </div>
  );
}
