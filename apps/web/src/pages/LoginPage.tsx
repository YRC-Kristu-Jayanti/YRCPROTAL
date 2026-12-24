import React, { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ArrowRight, Eye, EyeOff, Lock, Mail, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ApiError } from '../lib/api';
import { YrcLogo, btnPrimaryCls, inputCls } from '../components/ui/GlassUI';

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
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault(); setError(null); setSubmitting(true);
    try { await login(email, password); navigate('/dashboard'); }
    catch (err) { setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Unable to sign in. Verify your credentials.'); }
    finally { setSubmitting(false); }
  };

  return <main className="relative min-h-[100svh] overflow-hidden bg-[#08090c] text-white">
    <div className="absolute inset-0 bg-[linear-gradient(110deg,rgba(7,8,11,.76)_0%,rgba(7,8,11,.62)_44%,rgba(7,8,11,.54)_100%),url('/branding/building.jpg')] bg-cover bg-[center_58%]" />
    <div aria-hidden="true" className="pointer-events-none absolute -left-32 top-0 h-full w-1/2 -skew-x-12 border-r border-rose-500/20 bg-rose-700/[.07]" />
    <nav aria-label="YRC values" className="absolute right-8 top-7 z-10 hidden items-center gap-4 text-[10px] font-medium uppercase tracking-[.25em] text-white sm:flex lg:right-16"><span>Serve</span><span className="text-[#E31837]">·</span><span>Support</span><span className="text-[#E31837]">·</span><span>Empower</span></nav>
    <div className="relative mx-auto grid min-h-[100svh] max-w-[1500px] items-center gap-10 px-5 py-8 sm:px-10 lg:grid-cols-2 lg:gap-16 lg:px-16">
      <section className="max-w-xl">
        <div className="flex items-center gap-4"><YrcLogo size={62} /><div className="border-l border-white/20 pl-4"><p className="text-xs font-semibold uppercase tracking-[.25em] text-rose-300">YRC SYS 2.0</p><p className="mt-1 font-display text-sm font-medium text-zinc-300">Kristu Jayanti University</p></div></div>
        <h1 className="mt-10 max-w-2xl font-display text-5xl font-extrabold leading-[.98] tracking-tight sm:text-6xl lg:text-7xl">Youth Red Cross</h1>
        <span aria-hidden="true" className="mt-5 block h-1 w-48 -rotate-2 rounded-full bg-[#E31837] sm:w-64" />
        <p className="mt-7 max-w-md text-lg font-medium leading-7 text-zinc-100 sm:text-xl">Kristu Jayanti University</p>
        <p className="mt-3 max-w-md text-base leading-7 text-zinc-300 sm:text-lg">Together for a kinder, healthier and more compassionate world.</p>
      </section>
      <motion.section initial={{ opacity: 0, y: 15 }} animate={{ opacity: 1, y: 0 }} className="mx-auto w-full max-w-[480px] rounded-3xl border border-white/10 bg-[#111216]/85 p-6 shadow-[0_24px_90px_rgba(0,0,0,.48)] backdrop-blur-xl sm:p-9">
        <div className="mb-7 grid grid-cols-2 border-b border-white/10 text-center"><span aria-current="page" className="border-b-2 border-[#E31837] px-4 pb-4 text-sm font-semibold text-white">Login</span><Link to="/register" className="border-b-2 border-transparent px-4 pb-4 text-sm text-zinc-400 transition hover:text-white">Register</Link></div>
        <h2 className="text-center font-display text-3xl font-bold">Welcome Back!</h2><p className="mt-2 text-center text-sm text-zinc-300">Sign in to continue to YRC SYS 2.0</p>
        {maintenanceStatus?.isEnabled && isRecovery && <div className="mt-5 flex gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100"><ShieldCheck size={16} className="shrink-0" />Maintenance is active. Only Super Admin accounts may sign in for recovery.</div>}
        {error && <div role="alert" className="mt-5 flex gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-100"><ShieldAlert size={16} className="shrink-0" />{error}</div>}
        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <label className="block text-xs font-medium text-zinc-300">Email address<div className="relative mt-2"><Mail size={16} className="absolute left-3.5 top-3.5 text-zinc-500" /><input type="email" autoComplete="username" required value={email} onChange={e=>setEmail(e.target.value)} placeholder="name@kristujayanti.com" className={`${inputCls} pl-10`} /></div></label>
          <label className="block text-xs font-medium text-zinc-300">Password<div className="relative mt-2"><Lock size={16} className="absolute left-3.5 top-3.5 text-zinc-500" /><input type={showPassword?'text':'password'} autoComplete="current-password" required value={password} onChange={e=>setPassword(e.target.value)} className={`${inputCls} px-10`} /><button type="button" aria-label={showPassword?'Hide password':'Show password'} aria-pressed={showPassword} onClick={()=>setShowPassword(v=>!v)} className="absolute right-3 top-3 text-zinc-400 hover:text-white">{showPassword?<EyeOff size={17}/>:<Eye size={17}/>}</button></div></label>
          <div className="flex items-center justify-between text-xs"><label className="flex items-center gap-2 text-zinc-400"><input type="checkbox" checked={remember} onChange={e=>setRemember(e.target.checked)} className="accent-rose-600" />Remember me</label><Link to="/forgot-password" className="text-rose-300 hover:underline">Forgot password?</Link></div>
          <button type="submit" disabled={submitting} className={`${btnPrimaryCls} mt-2 min-h-12 w-full`}>{submitting?'Signing in…':'Sign In'}<ArrowRight size={16}/></button>
        </form>
        <p className="mt-6 border-t border-white/10 pt-5 text-center text-xs text-zinc-400">New to YRC? <Link to="/register" className="font-semibold text-[#FB7185] hover:underline">Register Here</Link></p>
      </motion.section>
    </div>
    <footer className="pointer-events-none absolute inset-x-6 bottom-5 hidden items-center justify-between text-[9px] uppercase tracking-[.22em] text-white/65 sm:flex lg:inset-x-16"><span>Youth Red Cross <span className="px-2 text-[#E31837]">·</span> Kristu Jayanti University</span><span className="italic normal-case tracking-[.18em]">Together for a Better Tomorrow</span></footer>
  </main>;
}
