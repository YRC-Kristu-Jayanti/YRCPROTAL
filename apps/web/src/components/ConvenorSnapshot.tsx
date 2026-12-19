import React, { useEffect, useState } from 'react';
import { UsersRound } from 'lucide-react';
import { Link } from 'react-router-dom';
import { ApiError, api } from '../lib/api';
import { GlassCard } from './ui/GlassUI';

type Contact = { id: string; name: string; designation: string; department_name: string; photo_mime_type: string | null; updated_at: string };

export function ConvenorSnapshot() {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    api.get<Contact[]>('/convenors').then((rows) => { if (active) setContacts(rows.slice(0, 4)); })
      .catch((err) => { if (active) setError(err instanceof ApiError ? err.message : 'Could not load department contacts.'); })
      .finally(() => { if (active) setLoaded(true); });
    return () => { active = false; };
  }, []);

  return <GlassCard className="overflow-hidden">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex items-center gap-3"><div className="rounded-xl border border-amber-300/20 bg-amber-300/[.07] p-2.5 text-amber-200"><UsersRound className="h-4 w-4" /></div><div><p className="text-[10px] font-semibold uppercase tracking-[.16em] text-zinc-500">Department contacts</p><h3 className="mt-0.5 font-display font-bold text-white">Student Convenors</h3></div></div>
      <Link to="/convenors" className="rounded-lg border border-white/10 px-3 py-2 text-xs font-medium text-zinc-200 hover:border-white/20 hover:text-white">View full directory</Link>
    </div>
    {!loaded ? <div className="mt-4 h-12 animate-pulse rounded-xl bg-white/[.04]" aria-label="Loading department contacts" />
      : error ? <p role="alert" className="mt-4 text-xs text-rose-200">{error}</p>
      : contacts.length === 0 ? <p className="mt-4 text-sm text-zinc-500">No department contact cards have been published yet.</p>
      : <div className="mt-4 grid gap-3 sm:grid-cols-2">{contacts.map((person) => <div key={person.id} className="flex items-center gap-3 rounded-xl border border-white/[.07] bg-white/[.025] p-3"><div className="grid h-10 w-10 shrink-0 place-items-center overflow-hidden rounded-xl border border-white/10 bg-white/[.05] text-xs font-semibold text-white">{person.photo_mime_type ? <img src={`/api/v1/convenors/${person.id}/photo?v=${encodeURIComponent(person.updated_at)}`} alt="" className="h-full w-full object-cover" /> : person.name.split(/\s+/).slice(0,2).map((part) => part[0]).join('').toUpperCase()}</div><div className="min-w-0"><p className="truncate text-sm font-medium text-zinc-100">{person.name}</p><p className="truncate text-xs text-zinc-500">{person.designation} · {person.department_name}</p></div></div>)}</div>}
  </GlassCard>;
}
