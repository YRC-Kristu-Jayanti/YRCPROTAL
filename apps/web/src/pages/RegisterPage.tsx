import React, { useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ShieldAlert, UserPlus, UserRound } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ApiError, api } from '../lib/api';
import { YrcLogo, btnPrimaryCls, inputCls } from '../components/ui/GlassUI';
import { CinematicAccents } from '../components/ui/CinematicAccents';
import { DepartmentPicker } from '../components/ui/DepartmentPicker';
import { SearchablePicker } from '../components/ui/SearchablePicker';
import { KJU_COURSES } from '../data/kjuCourses';

interface RegOptions {
  allowSelfRegistration: boolean;
  departments: Array<{ id: string; code: string; name: string }>;
  batches: Array<{ id: string; batch_code: string; name: string; start_year: number; current_semester_label: string | null }>;
}

export function RegisterPage() {
  const { register } = useAuth();
  const formId = useId();
  const [options, setOptions] = useState<RegOptions | null>(null);
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [manualBatchId, setManualBatchId] = useState<string | null>(null);

  const [form, setForm] = useState({
    fullName: '',
    dateOfBirth: '',
    registrationNumber: '',
    departmentId: '',
    course: '',
    batchId: '',
    email: '',
    mobileNumber: '',
    gender: 'PREFER_NOT_TO_SAY',
    bloodGroup: 'UNKNOWN',
    password: '',
    confirmPassword: '',
    termsAccepted: false,
  });

  const loadRegistrationOptions = async () => {
    setOptionsLoading(true);
    setError(null);
    try {
      const data = await api.get<RegOptions>('/auth/registration-options');
      setOptions(data);
      setForm((f) => ({
        ...f,
        departmentId: data.departments[0]?.id ?? '',
        batchId: '',
      }));
      setManualBatchId(null);
    } catch (err) {
      setError(err instanceof ApiError
        ? err.message
        : 'The YRC service cannot be reached. Check that the API is running and reachable, then retry.');
    } finally {
      setOptionsLoading(false);
    }
  };

  useEffect(() => { void loadRegistrationOptions(); }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await register({ ...form, batchId: form.batchId || undefined });
      setSubmitted(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Registration failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const inferBatch = (normalizedRegistrationNumber: string) => {
    const fourDigitYear = normalizedRegistrationNumber.match(/^(20\d{2})/)?.[1];
    const twoDigitYear = normalizedRegistrationNumber.match(/^(\d{2})(?=[A-Z])/)?.[1];
    const year = fourDigitYear ?? (twoDigitYear ? `20${twoDigitYear}` : '');
    if (!year) return null;
    const matches = options?.batches.filter((batch) => String(batch.start_year) === year || batch.batch_code === year) ?? [];
    return matches.length === 1 ? matches[0] : null;
  };
  const inferredBatch = inferBatch(form.registrationNumber.trim().toUpperCase());

  return (
    <main className="auth-cinematic-page register-cinematic-page relative overflow-hidden bg-[#08090c] text-white">
      <div aria-hidden="true" className="auth-cinematic-photo absolute inset-0" />
      <CinematicAccents className="z-[1]" />
      <header className="auth-cinematic-header absolute inset-x-0 top-0 z-10 flex items-start justify-between">
        <Link to="/register" aria-label="YRC SYS 2.0 home" className="auth-cinematic-brand flex items-center gap-2">
          <YrcLogo size={82} className="auth-cinematic-logo" />
          <span className="auth-brand-copy border-l border-white/25 pl-4"><span className="block text-[27px] font-extrabold leading-none tracking-[-.035em] text-white">YRC SYS 2.0</span><span className="mt-2 block text-[16px] font-medium leading-none text-white">Kristu Jayanti University</span></span>
        </Link>
        <nav aria-label="YRC values" className="auth-cinematic-nav flex items-center uppercase text-white"><span>Serve</span><i aria-hidden="true">·</i><span>Support</span><i aria-hidden="true">·</i><span>Empower</span></nav>
      </header>

      <div className="register-cinematic-layout">
      <section className="register-cinematic-hero">
        <h1 className="login-cinematic-headline register-cinematic-headline font-display font-extrabold"><span>Humanity</span><span>Never Stops.</span><span className="text-[#E31837]">Neither Do We.</span></h1>
        <svg className="login-cinematic-underline" aria-hidden="true" viewBox="0 0 300 38" preserveAspectRatio="none"><path d="M3 34C68 1 168-5 296 13" fill="none" stroke="#E31837" strokeWidth="8" strokeLinecap="round" /></svg>
        <p className="register-cinematic-support"><strong>Youth Red Cross, Kristu Jayanti University</strong><span>Uniting for a kinder, healthier and<br className="hidden sm:block" /> more compassionate world.</span></p>
      </section>
      <motion.div
        initial={{ opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        className="auth-card register-cinematic-card w-full border border-white/20 shadow-[0_22px_64px_rgba(0,0,0,.5)] backdrop-blur-xl"
      >
        <div className="login-cinematic-tabs grid grid-cols-2 border-b border-white/10">
          <Link to="/login" className="login-cinematic-tab login-cinematic-tab-inactive"><UserRound aria-hidden="true" /><span>Login</span></Link>
          <span aria-current="page" className="login-cinematic-tab login-cinematic-tab-active"><UserPlus aria-hidden="true" /><span>Register</span></span>
        </div>
        <div className="register-cinematic-card-content">
          <h1 className="font-display font-bold text-white">YRC Volunteer Self-Registration</h1>

        {!options ? (
          <div role="status" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-100">
            <p>{optionsLoading ? 'Loading KJU departments and academic batches…' : error}</p>
            {!optionsLoading && <button type="button" onClick={() => void loadRegistrationOptions()} className={`${btnPrimaryCls} mt-4`}>Retry</button>}
          </div>
        ) : !options.allowSelfRegistration ? (
          <div className="rounded-xl bg-amber-500/15 border border-amber-500/30 p-4 text-sm text-amber-200">
            Volunteer self-registration is currently closed by the YRC Coordinator. Please contact your Department Administrator.
          </div>
        ) : submitted ? (
          <div role="status" className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 p-5 text-sm text-emerald-100">
            <h2 className="font-semibold text-white">Registration submitted for approval</h2>
            <p className="mt-2 text-emerald-100/80">A department administrator will review your application. Use your university registration number and email to track its status.</p>
            <Link to="/register/track" className="mt-4 inline-flex font-semibold text-amber-300 hover:underline">Track your application</Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="register-form space-y-6">
            {error && (
              <div className="rounded-xl bg-rose-500/15 border border-rose-500/30 p-3 text-xs text-rose-200 flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <div className="grid min-w-0 grid-cols-1 gap-x-5 gap-y-5 sm:grid-cols-2 sm:gap-x-6 lg:gap-x-8">
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">Full Name *</label>
                <input
                  required
                  value={form.fullName}
                  onChange={(e) => setForm({ ...form, fullName: e.target.value })}
                  placeholder="As per KJU University ID"
                  className={inputCls}
                />
              </div>
              <div>
                <label htmlFor={`${formId}-dob`} className="block text-xs font-medium text-zinc-300 mb-1">Date of Birth *</label>
                <input
                  id={`${formId}-dob`}
                  required
                  type="date"
                  max={new Date().toISOString().slice(0, 10)}
                  value={form.dateOfBirth}
                  onChange={(e) => setForm({ ...form, dateOfBirth: e.target.value })}
                  className={inputCls}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">
                  University Registration No *
                </label>
                <input
                  required
                  value={form.registrationNumber}
                  onChange={(e) => {
                    const registrationNumber = e.target.value.trim().toUpperCase();
                    const detected = inferBatch(registrationNumber);
                    setForm({ ...form, registrationNumber, batchId: manualBatchId ?? detected?.id ?? '' });
                  }}
                  placeholder="e.g. 26BCAA101"
                  className={`${inputCls} font-mono uppercase`}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">Department *</label>
                <DepartmentPicker
                  options={options?.departments ?? []}
                  value={form.departmentId}
                  onChange={(departmentId) => setForm({ ...form, departmentId })}
                  placeholder="Type a department or code"
                  ariaLabel="Department"
                />
                <p className="mt-1.5 text-[10px] text-zinc-500">Choose your active university department.</p>
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">Course / Programme *</label>
                <SearchablePicker
                  options={KJU_COURSES.map((course) => ({ id: course, label: course }))}
                  value={form.course}
                  onChange={(course) => setForm({ ...form, course })}
                  placeholder="Type or choose your course / programme"
                  ariaLabel="Course / Programme"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">Academic Batch *</label>
                <SearchablePicker
                  options={(options?.batches ?? []).map((batch) => ({
                    id: batch.id,
                    label: batch.name,
                    detail: batch.current_semester_label ?? undefined,
                    keywords: `${batch.batch_code} ${batch.start_year} ${batch.current_semester_label ?? ''}`,
                  }))}
                  value={form.batchId}
                  onChange={(batchId) => {
                    setManualBatchId(batchId || null);
                    setForm({ ...form, batchId });
                  }}
                  placeholder="Type or choose an academic batch"
                  ariaLabel="Academic batch"
                />
                <p className="mt-1.5 text-[10px] text-zinc-500">{inferredBatch ? `Detected ${inferredBatch.name} from your registration number. You can correct it if needed.` : 'We will identify your admission batch from your registration number when possible.'}</p>
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">Gender</label>
                <select
                  value={form.gender}
                  onChange={(e) => setForm({ ...form, gender: e.target.value })}
                  className={inputCls}
                >
                  <option value="FEMALE" className="bg-zinc-900">Female</option>
                  <option value="MALE" className="bg-zinc-900">Male</option>
                  <option value="NON_BINARY" className="bg-zinc-900">Non-Binary</option>
                  <option value="PREFER_NOT_TO_SAY" className="bg-zinc-900">Prefer not to say</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">Blood Group *</label>
                <select
                  required
                  value={form.bloodGroup}
                  onChange={(e) => setForm({ ...form, bloodGroup: e.target.value })}
                  className={inputCls}
                >
                  <option value="UNKNOWN" className="bg-zinc-900">Not known / Not tested</option>
                  {['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'].map((group) => (
                    <option key={group} value={group} className="bg-zinc-900">{group}</option>
                  ))}
                </select>
                <p className="mt-1 text-[10px] text-zinc-500">Choose UNKNOWN if you have not confirmed your blood group.</p>
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">Email *</label>
                <input
                  type="email"
                  required
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                  placeholder="student@kristujayanti.com"
                  className={inputCls}
                />
                <p className="mt-1 text-[10px] text-zinc-500">Use your KJU email ending in @kristujayanti.com. It is used to track your application.</p>
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-300 mb-1">Mobile Number *</label>
                <input
                  required
                  value={form.mobileNumber}
                  onChange={(e) => setForm({ ...form, mobileNumber: e.target.value })}
                  placeholder="+91 98XXXXXXXX"
                  className={inputCls}
                />
              </div>
            </div>

            <p className="rounded-xl border border-white/10 bg-white/[.03] p-3 text-xs leading-5 text-zinc-300">Your phone number is collected for YRC administration. Authorized YRC coordinators may access it for university-wide blood-donation coordination. It is not publicly available, and this does not commit you to donating blood.</p>

            <div className="grid min-w-0 grid-cols-1 gap-x-6 gap-y-5 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-1.5">
              <label className="block text-xs font-medium text-zinc-300">
                Account Password (min 8 characters) *
              </label>
              <input
                type="password"
                required
                minLength={8}
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                placeholder="Create a strong password"
                className={inputCls}
              />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${formId}-confirm-password`} className="block text-xs font-medium text-zinc-300">Confirm password *</label>
              <input
                id={`${formId}-confirm-password`}
                type="password"
                required
                minLength={8}
                value={form.confirmPassword}
                onChange={(e) => setForm({ ...form, confirmPassword: e.target.value })}
                placeholder="Confirm password"
                className={inputCls}
              />
              </div>
            </div>

            <label className="flex items-start gap-2 text-xs text-zinc-300">
              <input
                type="checkbox"
                required
                checked={form.termsAccepted}
                onChange={(e) => setForm({ ...form, termsAccepted: e.target.checked })}
                className="mt-0.5 h-4 w-4 shrink-0 accent-rose-500"
              />
              <span className="leading-5">I confirm my information is accurate and agree to have my volunteer application reviewed by the YRC team.</span>
            </label>

            <button type="submit" disabled={submitting} className={`${btnPrimaryCls} min-h-12 w-full px-5`}>
              <UserPlus className="w-4 h-4" />
              {submitting ? 'Submitting Registration...' : 'Submit Registration for Approval'}
            </button>
          </form>
        )}

        {!submitted && <div className="mt-7 border-t border-white/10 pt-5 text-center text-xs leading-5 text-zinc-400">
          <Link to="/register/track" className="font-semibold text-amber-300 hover:underline">Track an existing application</Link>
          {' · '}
          <Link to="/login" className="font-semibold text-[#FB7185] hover:underline">Already a volunteer? Sign in</Link>
        </div>}
        </div>
      </motion.div>
      </div>
      <footer className="auth-cinematic-footer auth-cinematic-footer-register relative z-10 flex items-center justify-between uppercase"><span>Youth Red Cross <i>·</i> Kristu Jayanti University</span><span className="auth-footer-motto">Together for a Better Tomorrow</span></footer>
    </main>
  );
}
