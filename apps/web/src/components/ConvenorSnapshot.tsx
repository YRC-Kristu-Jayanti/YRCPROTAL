import React, { useEffect, useState } from 'react';
import { Mail, Phone, UsersRound } from 'lucide-react';
import { ApiError, api } from '../lib/api';
import { GlassCard } from './ui/GlassUI';

type Contact = { id: string; name: string; designation: string; department_name: string; phone: string | null; email: string | null; photo_mime_type: string | null; updated_at: string };

export function ConvenorSnapshot() {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    api.get<Contact[]>('/convenors').then((rows) => { if (active) setContacts(rows); })
      .catch((err) => { if (active) setError(err instanceof ApiError ? err.message : 'Could not load department contacts.'); })
      .finally(() => { if (active) setLoaded(true); });
    return () => { active = false; };
  }, []);

  return <GlassCard className="overflow-hidden">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex items-center gap-3"><div className="rounded-xl border border-amber-300/20 bg-amber-300/[.07] p-2.5 text-amber-200"><UsersRound className="h-4 w-4" /></div><div><p className="text-[10px] font-semibold uppercase tracking-[.16em] text-zinc-500">Department contacts</p><h3 className="mt-0.5 font-display font-bold text-white">Student Convenors</h3></div></div>
    </div>
    {!loaded ? <div className="mt-4 h-12 animate-pulse rounded-xl bg-white/[.04]" aria-label="Loading department contacts" />
      : error ? <p role="alert" className="mt-4 text-xs text-rose-200">{error}</p>
      : contacts.length === 0 ? <p className="mt-4 text-sm text-zinc-500">No department contact cards have been published yet.</p>
      : <div className="mt-4 grid gap-3 sm:grid-cols-2">{contacts.map((person) => <div key={person.id} className="flex items-start gap-3 rounded-xl border border-white/[.07] bg-white/[.025] p-3"><div className="grid h-10 w-10 shrink-0 place-items-center overflow-hidden rounded-xl border border-white/10 bg-white/[.05] text-xs font-semibold text-white">{person.photo_mime_type ? <img src={`/api/v1/convenors/${person.id}/photo?v=${encodeURIComponent(person.updated_at)}`} alt="" className="h-full w-full object-cover" /> : person.name.split(/\s+/).slice(0,2).map((part) => part[0]).join('').toUpperCase()}</div><div className="min-w-0 flex-1"><p className="text-sm font-medium text-zinc-100">{person.name}</p><p className="mt-0.5 text-xs text-amber-200">{person.designation}</p><p className="text-xs text-zinc-400">{person.department_name}</p>{person.phone && <a href={`tel:${person.phone}`} className="mt-2 flex items-center gap-2 text-sm text-zinc-200 hover:text-white"><Phone className="h-3.5 w-3.5 shrink-0 text-rose-300" />{person.phone}</a>}{person.email && <a href={`mailto:${person.email}`} className="mt-1 flex min-w-0 items-center gap-2 text-sm text-zinc-300 hover:text-white"><Mail className="h-3.5 w-3.5 shrink-0 text-amber-200" /><span className="break-all">{person.email}</span></a>}</div></div>)}</div>}
  </GlassCard>;
}
