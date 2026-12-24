import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, CalendarDays, CheckCircle2, Download, FileUp, MapPin, QrCode } from 'lucide-react';
import { PERMISSIONS, ROLES } from '@yrc/shared';
import { useAuth } from '../context/AuthContext';
import { ApiError, api } from '../lib/api';
import {
  GlassCard,
  PageHeader,
  StatusBadge,
  btnPrimaryCls,
  btnSecondaryCls,
  inputCls,
} from '../components/ui/GlassUI';

export function EventDetailsPage() {
  const { id } = useParams();
  const { user, hasPermission } = useAuth();
  const [detail, setDetail] = useState<any | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    if (!id) return;
    api.get(`/events/${id}`).then(setDetail);
  };

  useEffect(() => {
    load();
  }, [id]);

  const handlePublishToggle = async () => {
    if (!detail) return;
    const next = detail.event.status === 'PUBLISHED' ? 'DRAFT' : 'PUBLISHED';
    await api.patch(`/events/${detail.event.id}`, { status: next });
    load();
  };

  const handleSelfRegister = async () => {
    if (!detail) return;
    setError(null);
    setMessage(null);
    try {
      await api.post(`/events/${detail.event.id}/register`);
      setMessage('Successfully registered for this YRC event.');
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Registration failed.');
    }
  };

  const handleDocUpload = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!detail) return;
    const fileInput = e.currentTarget.elements.namedItem('doc') as HTMLInputElement;
    if (!fileInput?.files?.[0]) return;
    const fd = new FormData();
    fd.append('file', fileInput.files[0]);
    try {
      await api.post(`/events/${detail.event.id}/documentation`, fd);
      setMessage('Event documentation uploaded successfully.');
      e.currentTarget.reset();
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Upload failed.');
    }
  };

  const handleDocDownload = async (doc: { id: string; original_name: string }) => {
    setError(null);
    try {
      const blob = await api.download(`/files/${doc.id}`);
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = doc.original_name;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'File download failed.');
    }
  };

  if (!detail) return <div className="glass-panel rounded-2xl h-48 animate-pulse" />;

  const { event, batchSemesterMappings, participants, documentation, stats } = detail;
  const canEdit =
    hasPermission(PERMISSIONS.EVENTS_CREATE_UNIVERSITY) ||
    hasPermission(PERMISSIONS.EVENTS_CREATE_DEPARTMENT);

  return (
    <div className="space-y-6">
      <div>
        <Link to="/events" className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white mb-3">
          <ArrowLeft className="w-3.5 h-3.5" /> Back to Events
        </Link>
        <PageHeader
          title={event.title}
          subtitle={`${event.category_name} • ${event.owner_department_name ?? 'University-Wide (KJU)'}`}
          actions={
            <>
              {user?.role === ROLES.VOLUNTEER && event.status === 'PUBLISHED' && (
                <button type="button" onClick={handleSelfRegister} className={btnPrimaryCls}>
                  <CheckCircle2 className="w-4 h-4" /> Register to Participate
                </button>
              )}
              {hasPermission(PERMISSIONS.ATTENDANCE_SCAN_QR) && (
                <Link to={`/qr-scanner?eventId=${event.id}`} className={btnPrimaryCls}>
                  <QrCode className="w-4 h-4" /> Scan QR Attendance
                </Link>
              )}
              {canEdit && (
                <button type="button" onClick={handlePublishToggle} className={btnSecondaryCls}>
                  {event.status === 'PUBLISHED' ? 'Unpublish' : 'Publish Event'}
                </button>
              )}
            </>
          }
        />
      </div>

      {message && <div className="rounded-xl bg-emerald-500/15 border border-emerald-500/30 p-3 text-xs text-emerald-200">{message}</div>}
      {error && <div className="rounded-xl bg-rose-500/15 border border-rose-500/30 p-3 text-xs text-rose-200">{error}</div>}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <GlassCard className="lg:col-span-2 space-y-4">
          <div className="flex items-center gap-2">
            <StatusBadge status={event.status} />
            <StatusBadge status={event.semester_applicability === 'CUSTOM' ? 'LEGACY_MAPPING' : `${event.semester_applicability}_SEMESTER`} />
            {event.is_compulsory && <StatusBadge status="COMPULSORY" />}
          </div>
          <p className="text-sm text-zinc-200 leading-relaxed">{event.description}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-white/10 text-xs text-zinc-300">
            <p className="flex items-center gap-2">
              <CalendarDays className="w-4 h-4 text-[#FB7185]" />
              {new Date(event.event_date).toLocaleString()}
            </p>
            <p className="flex items-center gap-2">
              <MapPin className="w-4 h-4 text-amber-400" />
              {event.location}
            </p>
          </div>
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-zinc-400 mb-2">
              Applicable Batch Semesters (fixed when the event was assigned)
            </p>
            <div className="flex flex-wrap gap-2">
              {batchSemesterMappings.map((m: any) => (
                <span key={m.id} className="px-3 py-1 rounded-xl bg-white/[0.05] border border-white/10 text-xs font-mono text-amber-200">
                  {m.batch_code} Batch → {m.semester_label}
                </span>
              ))}
            </div>
          </div>
        </GlassCard>

        <GlassCard className="space-y-4">
          <h3 className="font-display font-bold text-white">Event Attendance Telemetry</h3>
          <div className="grid grid-cols-3 gap-2 text-center text-xs">
            <div className="p-3 rounded-xl bg-white/[0.04]">
              <p className="text-zinc-500">Present</p>
              <p className="text-lg font-bold text-emerald-400 mt-1">{stats?.present_count ?? 0}</p>
            </div>
            <div className="p-3 rounded-xl bg-white/[0.04]">
              <p className="text-zinc-500">QR Scans</p>
              <p className="text-lg font-bold text-white mt-1">{stats?.qr_count ?? 0}</p>
            </div>
            <div className="p-3 rounded-xl bg-white/[0.04]">
              <p className="text-zinc-500">Manual</p>
              <p className="text-lg font-bold text-amber-300 mt-1">{stats?.manual_count ?? 0}</p>
            </div>
          </div>

          {hasPermission(PERMISSIONS.EVENTS_COORDINATE) && (
            <form onSubmit={handleDocUpload} className="pt-3 border-t border-white/10 space-y-2">
              <label className="block text-xs font-medium text-zinc-300">Upload Event Report / Photo</label>
              <input name="doc" type="file" accept=".pdf,.png,.jpg,.jpeg" required className={inputCls} />
              <button type="submit" className={`${btnSecondaryCls} w-full text-xs`}>
                <FileUp className="w-3.5 h-3.5" /> Upload Documentation
              </button>
            </form>
          )}

          {documentation.length > 0 && (
            <div className="space-y-1.5 text-xs">
              <p className="text-zinc-400 font-semibold">Attached Files</p>
              {documentation.map((doc: any) => (
                <div key={doc.id} className="flex items-center justify-between gap-3 p-2 rounded-lg bg-white/[0.03] text-zinc-300">
                  <span className="min-w-0 truncate">{doc.original_name} ({Math.round(doc.size_bytes / 1024)} KB)</span>
                  <button type="button" onClick={() => void handleDocDownload(doc)} className="inline-flex shrink-0 items-center gap-1 text-crimson-300 hover:text-white" aria-label={`Download ${doc.original_name}`}>
                    <Download className="w-3.5 h-3.5" /> Download
                  </button>
                </div>
              ))}
            </div>
          )}
        </GlassCard>
      </div>

      <GlassCard className="overflow-hidden p-0">
        <div className="px-5 py-4 border-b border-white/10 flex justify-between items-center">
          <h3 className="font-display font-bold text-white">Participants ({participants.length})</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-white/[0.04] text-zinc-400 uppercase tracking-wider border-b border-white/10">
              <tr>
                <th className="px-4 py-3">Reg. No</th>
                <th className="px-4 py-3">Volunteer</th>
                <th className="px-4 py-3">Department</th>
                <th className="px-4 py-3">Batch</th>
                <th className="px-4 py-3">Attendance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {participants.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-zinc-500">No registered participants yet.</td>
                </tr>
              ) : (
                participants.map((p: any) => (
                  <tr key={p.id}>
                    <td className="px-4 py-3 font-mono text-amber-300">{p.registration_number}</td>
                    <td className="px-4 py-3 text-white font-medium">{p.full_name}</td>
                    <td className="px-4 py-3 text-zinc-300">{p.department_name}</td>
                    <td className="px-4 py-3 font-mono text-zinc-400">{p.batch_code}</td>
                    <td className="px-4 py-3">
                      <StatusBadge status={p.attendance_status ?? p.registration_status} />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </GlassCard>
    </div>
  );
}
