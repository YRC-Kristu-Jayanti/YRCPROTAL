import React from 'react';
import { Link } from 'react-router-dom';
import { motion, useReducedMotion } from 'framer-motion';
import { ArrowUpRight, Clock3, HeartHandshake, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { MAINTENANCE_DEFAULTS } from '@yrc/shared';

export interface MaintenanceExperienceProps {
  headline?: string;
  description?: string;
  footer?: string;
  expectedReturnAt?: string | null;
  isPreview?: boolean;
  previewDevice?: 'desktop' | 'tablet' | 'mobile';
  onClosePreview?: () => void;
  onRetryStatus?: () => void;
  checkingStatus?: boolean;
}

function formatReturnTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

const improvements = [
  { number: '01', title: 'Volunteer account management', copy: 'Safer account lifecycle tools and more dependable administration.' },
  { number: '02', title: 'Department records', copy: 'Clearer assignments and accurate records for every YRC community.' },
  { number: '03', title: 'Historical data integrity', copy: 'Protecting volunteer activity and institutional records as we improve.' },
];

export function MaintenanceExperience({
  headline = MAINTENANCE_DEFAULTS.headline,
  description = MAINTENANCE_DEFAULTS.description,
  footer = MAINTENANCE_DEFAULTS.footer,
  expectedReturnAt = null,
  isPreview = false,
  previewDevice = 'desktop',
  onClosePreview,
  onRetryStatus,
  checkingStatus = false,
}: MaintenanceExperienceProps) {
  const reduceMotion = useReducedMotion();
  const returnTime = formatReturnTime(expectedReturnAt);
  const usesOfficialHeadline = headline.trim() === MAINTENANCE_DEFAULTS.headline;
  const enter = reduceMotion ? undefined : { initial: { opacity: 0, y: 18 }, animate: { opacity: 1, y: 0 }, transition: { duration: 0.65 } };

  return (
    <div data-testid="maintenance-experience" data-preview-device={isPreview ? previewDevice : undefined} className="min-h-[100dvh] overflow-hidden bg-[#080808] text-white selection:bg-rose-500/40">
      {isPreview && <style>{`
        [data-preview-device="desktop"] .maintenance-hero-content { display: grid !important; grid-template-columns: repeat(12,minmax(0,1fr)) !important; align-items: end !important; padding-left: 4rem !important; padding-right: 4rem !important; }
        [data-preview-device="desktop"] .maintenance-headline-column { grid-column: span 8 / span 8 !important; }
        [data-preview-device="desktop"] .maintenance-service-note { display: block !important; grid-column: span 4 / span 4 !important; }
        [data-preview-device="desktop"] .maintenance-hero { min-height: max(720px,calc(100dvh - 80px)) !important; }
        [data-preview-device="tablet"] .maintenance-hero { min-height: 720px !important; }
        [data-preview-device="tablet"] .maintenance-hero-content { display: block !important; padding: 3rem 2rem 5rem !important; }
        [data-preview-device="tablet"] .maintenance-service-note { display: none !important; }
        [data-preview-device="mobile"] .maintenance-hero { min-height: 660px !important; }
        [data-preview-device="mobile"] .maintenance-hero-content { display: block !important; padding: 2.5rem 1.25rem 4rem !important; }
        [data-preview-device="mobile"] .maintenance-headline-column { display: block !important; }
        [data-preview-device="mobile"] .maintenance-headline { font-size: 3.1rem !important; }
        [data-preview-device="mobile"] .maintenance-service-note { display: none !important; }
        [data-preview-device="mobile"] .maintenance-improvements-grid { display: block !important; }
        [data-preview-device="mobile"] .maintenance-improvement { padding-left: 0 !important; padding-right: 0 !important; }
      `}</style>}
      <header className="relative z-10 mx-auto flex max-w-[1500px] items-center justify-between gap-4 px-5 py-5 sm:px-10 lg:px-16">
        <a href="/" aria-label="YRC home" className="flex items-center gap-3">
          <span className="grid h-10 w-10 place-items-center rounded-full border border-rose-300/25 bg-[#C8102E]/15 text-rose-200"><HeartHandshake size={20} /></span>
          <span><span className="block font-display text-sm font-bold tracking-wide">YRC <span className="text-rose-400">SYS 2.0</span></span><span className="block text-[9px] uppercase tracking-[.28em] text-zinc-500">Kristu Jayanti University</span></span>
        </a>
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-2 rounded-full border border-amber-300/20 bg-amber-200/[.06] px-3 py-2 text-[10px] font-semibold uppercase tracking-[.16em] text-amber-100 sm:text-xs"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-300" />Scheduled maintenance</span>
          {isPreview && onClosePreview && <button onClick={onClosePreview} aria-label="Close preview" className="grid h-9 w-9 place-items-center rounded-full border border-white/15 hover:bg-white/10"><X size={17} /></button>}
          {!isPreview && onRetryStatus && <button onClick={onRetryStatus} disabled={checkingStatus} className="rounded-full border border-white/15 px-3 py-2 text-xs text-zinc-300 hover:bg-white/10 disabled:opacity-50"><RefreshCw size={14} className={checkingStatus ? 'animate-spin' : ''} /><span className="sr-only">Check status</span></button>}
          {!isPreview && <Link to="/login?recovery=1" aria-label="Super Admin recovery access" className="grid h-9 w-9 place-items-center rounded-full border border-rose-400/30 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20"><ShieldCheck size={16} /></Link>}
        </div>
      </header>

      <main>
        <section className="maintenance-hero relative isolate flex min-h-[660px] items-end overflow-hidden sm:min-h-[720px] lg:min-h-[calc(100svh-80px)]">
          <img src="/branding/building.jpg" alt="Kristu Jayanti University campus building" fetchPriority="high" className="absolute inset-0 -z-20 h-full w-full object-cover object-[center_58%]" />
          <div className="absolute inset-0 -z-10 bg-[linear-gradient(90deg,rgba(8,8,8,.94)_0%,rgba(8,8,8,.8)_42%,rgba(8,8,8,.2)_100%),linear-gradient(0deg,#080808_0%,transparent_48%,rgba(8,8,8,.26)_100%)]" />
          <div className="absolute inset-y-0 left-0 -z-10 w-[42%] bg-[#C8102E]/20 blur-[100px]" />
          <div aria-hidden="true" className="pointer-events-none absolute -right-24 top-20 -z-10 h-40 w-80 rotate-[-28deg] border-y border-rose-500/35 bg-rose-600/[.06] sm:top-28" />
          <motion.div {...enter} className="maintenance-hero-content mx-auto grid w-full max-w-[1500px] gap-12 px-5 pb-16 pt-16 sm:px-10 sm:pb-24 lg:grid-cols-12 lg:items-end lg:px-16 lg:pb-28">
            <div className="maintenance-headline-column lg:col-span-8">
              <div className="mb-7 flex items-center gap-3 text-[10px] font-semibold uppercase tracking-[.3em] text-rose-200 sm:text-xs"><span className="h-px w-10 bg-rose-400" />A short pause. A stronger service.</div>
              <h1 className="max-w-5xl font-display text-[clamp(3.1rem,8.6vw,8.25rem)] font-extrabold leading-[.9] tracking-[-.055em]">{usesOfficialHeadline ? <>Humanity Never Stops.<br /><span className="text-[#E31837]">Neither Do We.</span></> : headline}</h1>
              <p className="mt-8 max-w-2xl text-base leading-7 text-zinc-200 sm:text-lg sm:leading-8">{description}</p>
              <div className="mt-9 flex flex-wrap items-center gap-4">
                <div className="inline-flex items-center gap-3 border-l-2 border-rose-500 pl-4"><span className="text-[10px] uppercase tracking-[.22em] text-zinc-400">Platform status</span><span className="font-semibold text-white">Improving with care</span></div>
                {returnTime && <span className="inline-flex items-center gap-2 text-sm text-zinc-300"><Clock3 size={15} className="text-amber-300" />Expected return {returnTime}</span>}
              </div>
            </div>
            <div className="maintenance-service-note hidden border-l border-white/20 pl-6 text-xs leading-6 text-zinc-300 lg:col-span-4 lg:block"><span className="mb-2 block text-[10px] uppercase tracking-[.25em] text-amber-200">Service continues</span>Our mission carries on while we work behind the scenes to make YRC more reliable for every volunteer and every department.</div>
          </motion.div>
          <span className="absolute bottom-7 right-5 hidden text-[10px] uppercase tracking-[.24em] text-white/55 sm:block lg:right-16">Community · Care · Service</span>
        </section>

        <section className="mx-auto max-w-[1500px] px-5 py-20 sm:px-10 sm:py-28 lg:px-16">
          <div className="mb-12 flex flex-col justify-between gap-5 border-b border-white/10 pb-8 md:flex-row md:items-end"><div><p className="text-[10px] font-semibold uppercase tracking-[.28em] text-rose-300">What we’re strengthening</p><h2 className="mt-3 max-w-xl font-display text-3xl font-bold tracking-tight sm:text-5xl">Care for the people.<br /><span className="text-zinc-500">Care for the record.</span></h2></div><p className="max-w-sm text-sm leading-6 text-zinc-400">A thoughtful update to the systems that support our volunteers and their service.</p></div>
          <div className="maintenance-improvements-grid divide-y divide-white/10 border-y border-white/10 md:grid md:grid-cols-3 md:divide-x md:divide-y-0">
            {improvements.map((item, index) => <motion.article key={item.number} {...(reduceMotion ? {} : { initial: { opacity: 0, y: 12 }, animate: { opacity: 1, y: 0 }, transition: { delay: index * .08 } })} className="maintenance-improvement group py-7 md:px-7 md:py-8 first:md:pl-0 last:md:pr-0"><div className="flex items-center justify-between"><span className="font-mono text-xs text-rose-300">{item.number}</span><ArrowUpRight size={16} className="text-zinc-600 transition group-hover:-translate-y-1 group-hover:translate-x-1 group-hover:text-rose-300" /></div><h3 className="mt-8 font-display text-lg font-semibold capitalize text-white">{item.title}</h3><p className="mt-3 max-w-xs text-sm leading-6 text-zinc-400">{item.copy}</p></motion.article>)}
          </div>
        </section>
      </main>

      <footer className="border-t border-white/10 bg-[#101010] px-5 py-7 sm:px-10 lg:px-16"><div className="mx-auto flex max-w-[1500px] flex-col gap-2 text-[10px] uppercase tracking-[.2em] text-zinc-500 sm:flex-row sm:items-center sm:justify-between"><span>{footer}</span><span>Our service continues</span></div></footer>
    </div>
  );
}
