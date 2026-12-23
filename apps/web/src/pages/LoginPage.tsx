import React, { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ArrowRight, Lock, Mail, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ApiError } from '../lib/api';
import { AmbientBackground, YrcLogo, btnPrimaryCls, inputCls } from '../components/ui/GlassUI';

export function LoginPage() {
  const { login, maintenanceStatus } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const isRecovery = new URLSearchParams(location.search).get('recovery') === '1';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await login(email, password);
      navigate('/dashboard');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Unable to sign in. Verify your credentials.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-stage min-h-screen flex items-center justify-center p-4 sm:p-8">
      <AmbientBackground />
      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        className="auth-card w-full max-w-[560px] glass-mirror rounded-3xl p-6 sm:p-9"
      >
        <div className="flex items-center gap-4 mb-7">
          <YrcLogo size={56} />
          <div className="min-w-0 border-l border-white/10 pl-4">
            <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-[#FB7185]">
              Youth Red Cross
            </p>
            <p className="mt-1 text-xs font-medium text-zinc-400">KJU Bengaluru</p>
          </div>
        </div>

        <div className="auth-intro mb-6 rounded-2xl border border-white/[.07] bg-white/[.025] p-4 sm:p-5">
          <p className="text-[10px] font-semibold uppercase tracking-[.2em] text-amber-200">KJU · Bengaluru</p>
          <p className="mt-2 text-sm leading-relaxed text-zinc-300">Sign in to your Youth Red Cross institutional portal.</p>
          <div className="mt-4 flex items-center gap-2 text-[10px] font-medium uppercase tracking-[.12em] text-zinc-500"><span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,.8)]" /> Secure institutional access</div>
        </div>

        {maintenanceStatus?.isEnabled && isRecovery && (
          <div className="mb-4 rounded-xl bg-amber-500/15 border border-amber-500/30 p-3 text-xs text-amber-100 flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
            <span>
              <strong>Super Admin Recovery Access:</strong> Maintenance Mode is currently active. Only Super Admin accounts may sign in to manage or disable maintenance.
            </span>
          </div>
        )}

        {error && (
          <div className="mb-4 rounded-xl bg-rose-500/15 border border-rose-500/30 p-3 text-xs text-rose-200 flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">Institutional Email</label>
            <div className="relative">
              <Mail className="w-4 h-4 text-zinc-500 absolute left-3.5 top-3" />
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@kristujayanti.com"
                className={`${inputCls} pl-10`}
              />
            </div>
          </div>

          <div>
            <div className="flex justify-between items-center mb-1.5">
              <label className="text-xs font-medium text-zinc-300">Password</label>
              <Link to="/forgot-password" className="text-xs text-[#FB7185] hover:underline">
                Forgot password?
              </Link>
            </div>
            <div className="relative">
              <Lock className="w-4 h-4 text-zinc-500 absolute left-3.5 top-3" />
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className={`${inputCls} pl-10`}
              />
            </div>
          </div>

          <button type="submit" disabled={submitting} className={`${btnPrimaryCls} w-full mt-2`}>
            {submitting ? 'Authenticating...' : 'Sign In'}
            <ArrowRight className="w-4 h-4" />
          </button>
        </form>

        <div className="mt-6 pt-5 border-t border-white/10 flex items-center justify-between text-xs text-zinc-400">
          <span>New KJU YRC volunteer?</span>
          <Link to="/register" className="font-semibold text-amber-300 hover:text-amber-200">
            Volunteer Self-Registration →
          </Link>
        </div>
      </motion.div>
    </div>
  );
}
