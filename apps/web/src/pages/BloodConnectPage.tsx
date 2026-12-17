import React, { useEffect, useMemo, useState } from 'react';
import { Search, HeartPulse, Phone, RefreshCw } from 'lucide-react';
import { GlassCard, PageHeader, inputCls } from '../components/ui/GlassUI';
import { ApiError, api } from '../lib/api';

type BloodGroup = 'A+' | 'A-' | 'B+' | 'B-' | 'AB+' | 'AB-' | 'O+' | 'O-' | 'UNKNOWN';
interface DirectoryEntry {
  id: string;
  full_name: string;
  registration_number: string;
  email: string;
  mobile_number: string;
  blood_group: BloodGroup | null;
  department_name: string;
  department_code: string;
  batch_name: string;
  semester_label: string;
  account_status: string;
}
const groups: BloodGroup[] = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'UNKNOWN'];

export function BloodConnectPage() {
  const [records, setRecords] = useState<DirectoryEntry[]>([]);
  const [search, setSearch] = useState('');
  const [bloodGroup, setBloodGroup] = useState('ALL');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.get<DirectoryEntry[]>('/volunteers/blood-connect');
      setRecords(data);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load Blood Connect records.');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, []);

  const filtered = useMemo(() => records.filter((r) => {
    const q = search.trim().toLowerCase();
    const matchesSearch = !q || [r.full_name, r.registration_number, r.mobile_number, r.department_name, r.batch_name].some((v) => (v ?? '').toLowerCase().includes(q));
    const matchesGroup = bloodGroup === 'ALL' || (bloodGroup === 'UNKNOWN' ? !r.blood_group || r.blood_group === 'UNKNOWN' : r.blood_group === bloodGroup);
    return matchesSearch && matchesGroup;
  }), [records, search, bloodGroup]);

  return (
    <div className="space-y-6">
      <PageHeader title="Blood Connect" subtitle="KJU student blood-group directory for authorized YRC coordination" />
      <div className="rounded-2xl border border-rose-400/20 bg-rose-500/[.07] p-4 text-xs leading-6 text-rose-100/90">
        <div className="flex items-center gap-2 font-semibold text-rose-200"><HeartPulse className="h-4 w-4" /> Responsible use of student information</div>
        Only students who explicitly opt in are listed here. Contact details are visible to authorized YRC personnel for genuine blood-request coordination. A listed blood group does not mean the student has agreed to donate or is medically eligible. Donation is always voluntary; hospitals must confirm compatibility and eligibility.
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_190px_auto]">
        <div className="relative"><Search className="absolute left-3 top-3 h-4 w-4 text-zinc-500" /><input aria-label="Search students" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, registration no., phone, department…" className={`${inputCls} pl-10`} /></div>
        <select aria-label="Filter by blood group" value={bloodGroup} onChange={(e) => setBloodGroup(e.target.value)} className={inputCls}>
          <option value="ALL" className="bg-zinc-900">All blood groups</option>
          {groups.map((g) => <option key={g} value={g} className="bg-zinc-900">{g === 'UNKNOWN' ? 'Not provided' : g}</option>)}
        </select>
        <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/10 px-4 py-2 text-xs font-semibold text-zinc-200 hover:bg-white/[.06] disabled:opacity-50"><RefreshCw className="h-4 w-4" /> Refresh</button>
      </div>
      <div className="flex items-center justify-between text-xs text-zinc-400"><span>{filtered.length} students</span><span>{records.filter((r) => r.blood_group && r.blood_group !== 'UNKNOWN').length} with blood group recorded</span></div>
      {error && <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">{error}</div>}
      {loading ? <GlassCard className="text-sm text-zinc-400">Loading student directory…</GlassCard> : filtered.length === 0 ? <GlassCard className="text-sm text-zinc-400">No students match your search.</GlassCard> : (
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          {filtered.map((student) => (
            <GlassCard key={student.id} className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2"><h2 className="font-semibold text-white">{student.full_name}</h2><span className="rounded-full border border-rose-400/30 bg-rose-500/10 px-2.5 py-1 text-xs font-bold text-rose-200">{student.blood_group && student.blood_group !== 'UNKNOWN' ? student.blood_group : 'Not provided'}</span></div>
                <p className="mt-1 font-mono text-[11px] text-zinc-400">{student.registration_number}</p>
                <p className="mt-1 text-xs text-zinc-400">{student.department_name} · {student.batch_name} · {student.semester_label}</p>
              </div>
              <a href={`tel:${student.mobile_number}`} className="inline-flex shrink-0 items-center gap-2 rounded-xl border border-white/10 px-3 py-2 text-xs font-semibold text-zinc-200 hover:border-rose-400/30 hover:bg-rose-500/10"><Phone className="h-3.5 w-3.5" /> {student.mobile_number}</a>
            </GlassCard>
          ))}
        </div>
      )}
    </div>
  );
}
