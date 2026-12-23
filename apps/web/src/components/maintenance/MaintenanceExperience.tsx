import React, { Suspense, lazy, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { motion, useReducedMotion } from 'framer-motion';
import { Clock, EyeOff, RefreshCw, ShieldCheck, Sparkles, X } from 'lucide-react';
import { MAINTENANCE_DEFAULTS } from '@yrc/shared';
import { MaintenanceFallbackArt } from './MaintenanceFallbackArt';
import { detectWebGLSupport } from './webglSupport';

const LazyMaintenanceCanvas3D = lazy(() =>
  import('./MaintenanceCanvas3D').then((m) => ({ default: m.MaintenanceCanvas3D })),
);

class CanvasErrorBoundary extends React.Component<
  React.PropsWithChildren<{ onError: () => void; fallback: React.ReactNode }>,
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    this.props.onError();
  }

  render() {
    if (this.state.failed) return this.props.fallback;
    return this.props.children;
  }
}

export interface MaintenanceExperienceProps {
  headline?: string;
  description?: string;
  footer?: string;
  expectedReturnAt?: string | null;
  isPreview?: boolean;
  onClosePreview?: () => void;
  onRetryStatus?: () => void;
  checkingStatus?: boolean;
}

function formatReturnTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

export function MaintenanceExperience({
  headline = MAINTENANCE_DEFAULTS.headline,
  description = MAINTENANCE_DEFAULTS.description,
  footer = MAINTENANCE_DEFAULTS.footer,
  expectedReturnAt = null,
  isPreview = false,
  onClosePreview,
  onRetryStatus,
  checkingStatus = false,
}: MaintenanceExperienceProps) {
  const osReducedMotion = useReducedMotion();
  const [userReducedMotion, setUserReducedMotion] = useState(Boolean(osReducedMotion));
  const [webglReady, setWebglReady] = useState<boolean>(() => detectWebGLSupport());
  const [pulseSignal, setPulseSignal] = useState(0);

  useEffect(() => {
    setUserReducedMotion(Boolean(osReducedMotion));
  }, [osReducedMotion]);

  const formattedReturn = formatReturnTime(expectedReturnAt);

  const fallbackNode = (
    <MaintenanceFallbackArt
      reducedMotion={userReducedMotion}
      onPulse={() => setPulseSignal((s) => s + 1)}
    />
  );

  return (
    <div
      data-testid="maintenance-experience"
      className="relative flex min-h-[100dvh] w-full flex-col justify-between overflow-hidden bg-[#07080C] text-zinc-100"
    >
      {/* Atmospheric Deep Charcoal + Crimson/Gold Lighting Backdrop */}
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_50%_26%,rgba(200,16,46,0.2),transparent_44rem)]" />
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_80%_84%,rgba(245,158,11,0.08),transparent_36rem)]" />
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.14]"
        style={{
          backgroundImage:
            'linear-gradient(rgba(255,255,255,0.03) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.03) 1px, transparent 1px)',
          backgroundSize: '56px 56px',
          maskImage: 'radial-gradient(ellipse at center, black 15%, transparent 82%)',
        }}
      />

      {/* Top Utility Bar */}
      <header className="relative z-20 mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 px-4 pt-5 sm:px-8">
        <div className="inline-flex items-center gap-2.5 rounded-full border border-white/10 bg-black/55 px-3.5 py-1.5 backdrop-blur-xl">
          <span
            className={`h-2 w-2 rounded-full ${
              isPreview ? 'bg-amber-400' : 'bg-[#E11D48] shadow-[0_0_10px_#E11D48]'
            }`}
          />
          <span className="text-[11px] font-semibold uppercase tracking-[0.2em] text-zinc-200">
            {isPreview ? 'Maintenance Live Preview' : 'YRC SYS 2.0 · Maintenance'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={userReducedMotion}
            onClick={() => setUserReducedMotion((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-white/[0.09] hover:text-white transition-colors cursor-pointer"
          >
            <EyeOff className="h-3.5 w-3.5 text-amber-300" />
            {userReducedMotion ? 'Motion Reduced' : 'Reduce Motion'}
          </button>

          {!isPreview && onRetryStatus && (
            <button
              type="button"
              onClick={onRetryStatus}
              disabled={checkingStatus}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.05] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/[0.1] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${checkingStatus ? 'animate-spin' : ''}`} />
              {checkingStatus ? 'Checking...' : 'Check Status'}
            </button>
          )}

          {!isPreview ? (
            <Link
              to="/login?recovery=1"
              className="inline-flex items-center gap-1.5 rounded-full border border-[#C8102E]/40 bg-[#C8102E]/15 px-3 py-1.5 text-xs font-semibold text-rose-200 hover:bg-[#C8102E]/30 transition-colors"
            >
              <ShieldCheck className="h-3.5 w-3.5 text-amber-300" />
              Super Admin Access
            </Link>
          ) : (
            onClosePreview && (
              <button
                type="button"
                onClick={onClosePreview}
                className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-white/20 transition-colors cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
                Close Preview
              </button>
            )
          )}
        </div>
      </header>

      {/* Main Split / Vertical Command Centre Layout */}
      <main className="relative z-10 mx-auto flex w-full max-w-6xl flex-1 flex-col items-center justify-center gap-6 px-4 py-6 sm:px-8 lg:grid lg:grid-cols-12 lg:gap-10">
        {/* Interactive 3D Humanitarian Sculpture Viewport */}
        <div className="relative flex w-full flex-col items-center lg:col-span-6">
          <div className="relative h-[280px] w-full max-w-[460px] sm:h-[360px] lg:h-[430px] rounded-3xl border border-white/[0.07] bg-black/25 backdrop-blur-sm overflow-hidden">
            {webglReady ? (
              <CanvasErrorBoundary
                onError={() => setWebglReady(false)}
                fallback={fallbackNode}
              >
                <Suspense fallback={fallbackNode}>
                  <LazyMaintenanceCanvas3D
                    reducedMotion={userReducedMotion}
                    pulseSignal={pulseSignal}
                    onWebGLFailure={() => setWebglReady(false)}
                  />
                </Suspense>
              </CanvasErrorBoundary>
            ) : (
              fallbackNode
            )}

            {/* Subtle interaction prompt */}
            <div className="pointer-events-none absolute bottom-3 inset-x-0 flex justify-center">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-black/60 px-3 py-1 text-[10px] font-medium uppercase tracking-[0.16em] text-zinc-400 backdrop-blur-md">
                <Sparkles className="h-3 w-3 text-[#FB7185]" />
                {webglReady
                  ? userReducedMotion
                    ? 'Reduced motion active · Click for pulse'
                    : 'Drag to rotate · Click for energy pulse'
                  : 'Interactive Fallback View'}
              </span>
            </div>
          </div>

          {webglReady && (
            <button
              type="button"
              onClick={() => setPulseSignal((s) => s + 1)}
              className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-[#E11D48]/35 bg-[#C8102E]/15 px-3.5 py-1.5 text-[11px] font-semibold text-rose-200 hover:bg-[#C8102E]/30 transition-colors cursor-pointer"
            >
              Trigger Energy Pulse
            </button>
          )}
        </div>

        {/* Official Institutional Announcement Card */}
        <motion.section
          initial={userReducedMotion ? false : { opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: userReducedMotion ? 0 : 0.45 }}
          aria-label="Platform maintenance announcement"
          className="w-full lg:col-span-6 glass-mirror rounded-3xl p-6 sm:p-9 space-y-5"
        >
          <div className="inline-flex items-center gap-2 rounded-full border border-amber-400/25 bg-amber-400/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.22em] text-amber-300">
            Service Continuity Notice
          </div>

          <h1 className="font-display text-2xl sm:text-4xl font-bold tracking-tight text-white leading-[1.15]">
            {headline}
          </h1>

          <p className="text-sm sm:text-base text-zinc-300 leading-relaxed">
            {description}
          </p>

          {formattedReturn && (
            <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-white/[0.04] px-4 py-3 text-xs sm:text-sm text-zinc-200">
              <Clock className="h-4 w-4 shrink-0 text-amber-400" />
              <div>
                <span className="text-zinc-400">Expected Return: </span>
                <span className="font-mono font-semibold text-white">{formattedReturn}</span>
              </div>
            </div>
          )}

          <div className="pt-4 border-t border-white/10 flex flex-wrap items-center justify-between gap-3">
            <p className="font-display text-[11px] sm:text-xs font-semibold uppercase tracking-[0.24em] text-[#FB7185]">
              {footer}
            </p>
            <span className="text-[11px] font-mono text-zinc-500">
              yrc-kju.netlify.app
            </span>
          </div>
        </motion.section>
      </main>

      <footer className="relative z-10 px-4 pb-5 text-center text-[11px] tracking-[0.18em] uppercase text-zinc-500">
        {footer}
      </footer>
    </div>
  );
}
