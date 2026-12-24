import React, { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Eye, EyeOff, Lock, Mail, ShieldAlert, ShieldCheck, UserPlus, UserRound } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ApiError } from '../lib/api';
import { YrcLogo } from '../components/ui/GlassUI';
import { CinematicAccents } from '../components/ui/CinematicAccents';

export function LoginPage() {
  const { login, maintenanceStatus } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const isRecovery = new URLSearchParams(location.search).get('recovery') === '1';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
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
    <main className="auth-cinematic-page login-cinematic-page relative min-h-[100svh] overflow-hidden bg-[#08090c] text-white">
      <div aria-hidden="true" className="auth-cinematic-photo absolute inset-0" />
      <CinematicAccents className="z-[1]" />

      <header className="auth-cinematic-header absolute inset-x-0 top-0 z-10 flex items-start justify-between">
        <Link to="/login" aria-label="YRC SYS 2.0 home" className="auth-cinematic-brand flex items-center gap-2">
          <YrcLogo size={82} className="auth-cinematic-logo" />
          <span className="auth-brand-copy border-l border-white/25 pl-4">
            <span className="block text-[27px] font-extrabold leading-none tracking-[-.035em] text-white">YRC SYS 2.0</span>
            <span className="mt-2 block text-[16px] font-medium leading-none text-white">Kristu Jayanti University</span>
          </span>
        </Link>
        <nav aria-label="YRC values" className="auth-cinematic-nav flex items-center uppercase text-white">
          <span>Serve</span><i aria-hidden="true">·</i><span>Support</span><i aria-hidden="true">·</i><span>Empower</span>
        </nav>
      </header>

      <section className="login-cinematic-hero absolute z-[2]" aria-label="Youth Red Cross mission">
        <h1 className="login-cinematic-headline font-display font-extrabold">
          <span>Humanity</span><span>Never Stops.</span><span className="text-[#E31837]">Neither Do We.</span>
        </h1>
        <svg className="login-cinematic-underline" aria-hidden="true" viewBox="0 0 300 38" preserveAspectRatio="none">
          <path d="M3 34C68 1 168-5 296 13" fill="none" stroke="#E31837" strokeWidth="8" strokeLinecap="round" />
        </svg>
        <p className="login-cinematic-support">
          <strong>Youth Red Cross, Kristu Jayanti University</strong>
          <span>Uniting for a kinder, healthier and<br className="hidden sm:block" /> more compassionate world.</span>
        </p>
      </section>

      <motion.section
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="login-cinematic-card absolute z-[3] overflow-hidden rounded-[32px] border border-white/25 bg-[#111116]/85 shadow-[0_22px_64px_rgba(0,0,0,.5)] backdrop-blur-xl"
      >
        <div className="login-cinematic-tabs grid grid-cols-2 border-b border-white/10">
          <span aria-current="page" className="login-cinematic-tab login-cinematic-tab-active"><UserRound aria-hidden="true" /><span>Login</span></span>
          <Link to="/register" className="login-cinematic-tab login-cinematic-tab-inactive"><UserPlus aria-hidden="true" /><span>Register</span></Link>
        </div>
        <div className="login-cinematic-form-wrap">
          <h2 className="text-center font-display text-[28px] font-bold leading-[1.2]">Welcome Back!</h2>
          <p className="mt-1.5 text-center text-[16px] leading-6 text-zinc-200">Sign in to continue to YRC SYS 2.0</p>
          {maintenanceStatus?.isEnabled && isRecovery && <div className="mt-5 flex gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100"><ShieldCheck size={16} className="shrink-0" />Maintenance is active. Only Super Admin accounts may sign in for recovery.</div>}
          {error && <div role="alert" className="mt-5 flex gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-100"><ShieldAlert size={16} className="shrink-0" />{error}</div>}
          <form onSubmit={handleSubmit} className="login-cinematic-form">
            <label className="sr-only" htmlFor="login-email">Email Address</label>
            <div className="login-cinematic-field">
              <Mail aria-hidden="true" />
              <input id="login-email" type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="Email Address" />
            </div>
            <label className="sr-only" htmlFor="login-password">Password</label>
            <div className="login-cinematic-field">
              <Lock aria-hidden="true" />
              <input id="login-password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Password" />
              <button type="button" aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword} onClick={() => setShowPassword((visible) => !visible)}>{showPassword ? <EyeOff size={20} /> : <Eye size={20} />}</button>
            </div>
            <div className="login-cinematic-options">
              <label><input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} /><span>Remember Me</span></label>
              <Link to="/forgot-password">Forgot Password?</Link>
            </div>
            <button type="submit" disabled={submitting} className="login-cinematic-submit">{submitting ? 'Signing in…' : 'Login'}</button>
          </form>
          <p className="login-cinematic-register">New to YRC? <Link to="/register">Register Here</Link></p>
        </div>
      </motion.section>

      <footer className="auth-cinematic-footer absolute inset-x-0 bottom-0 z-[3] flex items-center justify-between uppercase">
        <span>Youth Red Cross <i>·</i> Kristu Jayanti University</span>
        <span className="auth-footer-motto">Together for a Better Tomorrow</span>
      </footer>
    </main>
  );
}
