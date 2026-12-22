import React, { useCallback, useEffect, useState } from 'react';
import { NavLink, useLocation, useNavigate, useOutlet } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Award,
  BarChart3,
  Bell,
  Building2,
  CalendarDays,
  ClipboardCheck,
  ChevronLeft,
  ChevronRight,
  Layers,
  LayoutDashboard,
  KeyRound,
  HeartPulse,
  LogOut,
  Menu,
  QrCode,
  Settings,
  SlidersHorizontal,
  ShieldCheck,
  UserCircle2,
  Users,
  UsersRound,
  X,
} from 'lucide-react';
import { PERMISSIONS, ROLES } from '@yrc/shared';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../lib/api';
import { AmbientBackground, YrcLogo } from '../ui/GlassUI';

interface NavItem {
  to: string;
  label: string;
  icon: React.ReactNode;
  show: boolean;
}

interface DepartmentRestructureNotice {
  previous_department_code: string;
  previous_department_name: string;
  new_department_name: string;
}

export function AppShell() {
  const { user, volunteerProfile, logout, hasPermission, refreshUser } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const outlet = useOutlet();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [bloodGroupDraft, setBloodGroupDraft] = useState('UNKNOWN');
  const [bloodGroupSaving, setBloodGroupSaving] = useState(false);
  const [bloodGroupDismissed, setBloodGroupDismissed] = useState(false);
  const [bloodGroupError, setBloodGroupError] = useState<string | null>(null);
  const [departmentNotice, setDepartmentNotice] = useState<DepartmentRestructureNotice | null>(null);
  const [departmentNoticeLoading, setDepartmentNoticeLoading] = useState(false);
  const [departmentNoticeSaving, setDepartmentNoticeSaving] = useState(false);
  const [departmentNoticeError, setDepartmentNoticeError] = useState<string | null>(null);
  const [unreadAnnouncements, setUnreadAnnouncements] = useState(0);

  const loadDepartmentNotice = useCallback(async () => {
    if (user?.role !== ROLES.VOLUNTEER || !user.volunteerId) {
      setDepartmentNotice(null);
      setDepartmentNoticeError(null);
      return;
    }
    setDepartmentNoticeLoading(true);
    setDepartmentNoticeError(null);
    try {
      const result = await api.get<{ notice: DepartmentRestructureNotice | null }>('/auth/department-restructure-notice');
      setDepartmentNotice(result.notice);
    } catch (err) {
      setDepartmentNoticeError(err instanceof Error ? err.message : 'Unable to load the department update notice.');
    } finally {
      setDepartmentNoticeLoading(false);
    }
  }, [user?.role, user?.volunteerId]);

  useEffect(() => {
    void loadDepartmentNotice();
  }, [loadDepartmentNotice]);

  const acknowledgeDepartmentNotice = async () => {
    if (!departmentNotice || departmentNoticeSaving) return;
    setDepartmentNoticeSaving(true);
    setDepartmentNoticeError(null);
    try {
      await api.post('/auth/department-restructure-notice/acknowledge', {});
      setDepartmentNotice(null);
    } catch (err) {
      setDepartmentNoticeError(err instanceof Error ? err.message : 'Your acknowledgement could not be saved. Please retry.');
    } finally {
      setDepartmentNoticeSaving(false);
    }
  };

  useEffect(() => {
    setBloodGroupDismissed(false);
    setBloodGroupDraft(volunteerProfile?.blood_group || 'UNKNOWN');
  }, [user?.id, volunteerProfile?.id, volunteerProfile?.blood_group]);

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!mobileOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileOpen(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [mobileOpen]);

  useEffect(() => {
    let active = true;
    api
      .get<Array<{ is_read: boolean }>>('/announcements')
      .then((list) => {
        if (active) {
          setUnreadAnnouncements(list.filter((a) => !a.is_read).length);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [location.pathname]);

  if (!user) return null;

  const isVolunteer = user.role === ROLES.VOLUNTEER;
  const isSuperAdmin = user.role === ROLES.SUPER_ADMIN;
  const canViewConvenors = user.role === ROLES.SUPER_ADMIN
    || user.role === ROLES.DEPARTMENT_ADMIN
    || user.role === ROLES.DEPARTMENT_LEADER
    || user.role === ROLES.JOINT_SECRETARY;

  const navItems: NavItem[] = [
    {
      to: '/dashboard',
      label: 'Dashboard',
      icon: <LayoutDashboard className="w-4 h-4" />,
      show: true,
    },
    {
      to: '/departments',
      label: 'Departments',
      icon: <Building2 className="w-4 h-4" />,
      show: !isVolunteer,
    },
    {
      to: '/convenors',
      label: 'Convenors',
      icon: <UsersRound className="w-4 h-4" />,
      show: canViewConvenors,
    },
    {
      to: '/volunteers',
      label: 'Volunteers',
      icon: <Users className="w-4 h-4" />,
      show: hasPermission(PERMISSIONS.VOLUNTEERS_VIEW_ALL) || hasPermission(PERMISSIONS.VOLUNTEERS_VIEW_DEPT),
    },
    {
      to: '/blood-connect',
      label: 'Blood Connect',
      icon: <HeartPulse className="w-4 h-4" />,
      show: hasPermission(PERMISSIONS.BLOOD_CONNECT_VIEW),
    },
    {
      to: '/batches',
      label: 'Batch Management',
      icon: <Layers className="w-4 h-4" />,
      show: hasPermission(PERMISSIONS.BATCHES_MANAGE) || hasPermission(PERMISSIONS.VOLUNTEERS_VIEW_ALL) || hasPermission(PERMISSIONS.VOLUNTEERS_VIEW_DEPT) || hasPermission(PERMISSIONS.ELIGIBILITY_CONFIGURE_RULES),
    },
    {
      to: '/events',
      label: 'Events',
      icon: <CalendarDays className="w-4 h-4" />,
      show: true,
    },
    {
      to: '/attendance',
      label: 'Attendance',
      icon: <ClipboardCheck className="w-4 h-4" />,
      show: true,
    },
    {
      to: '/qr-scanner',
      label: 'QR Scanner',
      icon: <QrCode className="w-4 h-4" />,
      show: hasPermission(PERMISSIONS.ATTENDANCE_SCAN_QR),
    },
    {
      to: '/eligibility',
      label: 'Semester-wise Eligibility',
      icon: <Award className="w-4 h-4" />,
      show: true,
    },
    {
      to: '/credit-requirements',
      label: 'Credit Requirement Management',
      icon: <SlidersHorizontal className="w-4 h-4" />,
      show: hasPermission(PERMISSIONS.ELIGIBILITY_CONFIGURE_RULES),
    },
    {
      to: '/announcements',
      label: 'Announcements',
      icon: <Bell className="w-4 h-4" />,
      show: true,
    },
    {
      to: '/reports',
      label: 'Reports',
      icon: <BarChart3 className="w-4 h-4" />,
      show: hasPermission(PERMISSIONS.REPORTS_EXPORT_UNIVERSITY) || hasPermission(PERMISSIONS.REPORTS_EXPORT_DEPARTMENT),
    },
    {
      to: '/users',
      label: 'User Accounts',
      icon: <ShieldCheck className="w-4 h-4" />,
      show: hasPermission(PERMISSIONS.USERS_DELETE_ASSIGNED)
        || (user?.role !== ROLES.DEPARTMENT_ADMIN && hasPermission(PERMISSIONS.USERS_MANAGE)),
    },
    {
      to: '/password-resets',
      label: 'Password Resets',
      icon: <KeyRound className="w-4 h-4" />,
      show: hasPermission(PERMISSIONS.USERS_RESET_PASSWORDS),
    },
    {
      to: '/settings',
      label: 'System Settings',
      icon: <Settings className="w-4 h-4" />,
      show: hasPermission(PERMISSIONS.SETTINGS_MANAGE) || hasPermission(PERMISSIONS.AUDIT_LOGS_VIEW),
    },
    {
      to: '/profile',
      label: 'Profile & ID Pass',
      icon: <UserCircle2 className="w-4 h-4" />,
      show: true,
    },
  ].filter((i) => i.show);

  const handleBloodGroupSave = async () => {
    setBloodGroupSaving(true);
    setBloodGroupError(null);
    try {
      await api.patch('/auth/profile', { bloodGroup: bloodGroupDraft });
      await refreshUser();
      setBloodGroupDismissed(true);
    } catch {
      setBloodGroupError('Could not save your blood group. Please try again.');
    } finally {
      setBloodGroupSaving(false);
    }
  };

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  return (
    <div className="app-frame min-h-screen flex flex-col">
      <AmbientBackground />

      {/* Dynamic Island Floating Header */}
      <header className="app-header sticky top-3 z-40 px-3 sm:px-6">
        <div className="mx-auto max-w-[1440px] dynamic-island-pill rounded-full px-3.5 py-2 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen((v) => !v)}
              className="lg:hidden p-2 rounded-full text-zinc-300 hover:bg-white/10"
              aria-label="Toggle navigation"
            >
              {mobileOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
            </button>
            <NavLink to="/dashboard" className="nav-brand flex items-center gap-3 min-w-0">
              <YrcLogo size={36} />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-display font-bold text-sm text-white tracking-tight">
                    YRC SYS 2.0
                  </span>
                  <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#C8102E]/20 text-[#FB7185] border border-[#C8102E]/35">
                    {user.roleName}
                  </span>
                </div>
                <p className="text-[10px] text-zinc-400 truncate hidden md:block">
                  Kristu Jayanti University (KJU), Bengaluru
                </p>
              </div>
            </NavLink>
          </div>

          <div className="flex items-center gap-2">
            {hasPermission(PERMISSIONS.ATTENDANCE_SCAN_QR) && (
              <NavLink
                to="/qr-scanner"
                className="hidden sm:inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold bg-[#C8102E]/20 hover:bg-[#C8102E]/35 text-[#FDA4AF] border border-[#C8102E]/40 transition-colors"
              >
                <QrCode className="w-3.5 h-3.5" />
                Scan QR
              </NavLink>
            )}

            <NavLink
              to="/announcements"
              className={({ isActive }) => `nav-link relative p-2 rounded-full bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-zinc-200 transition-colors ${isActive ? 'text-white' : ''}`}
              title="Announcements"
            >
              <Bell className="w-4 h-4" />
              {unreadAnnouncements > 0 && (
                <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-[#C8102E] text-[10px] font-bold text-white flex items-center justify-center">
                  {unreadAnnouncements}
                </span>
              )}
            </NavLink>

            <NavLink
              to="/profile"
              className={({ isActive }) => `top-user hidden sm:flex items-center gap-2 rounded-full pl-2 pr-3 py-1 bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 transition-colors ${isActive ? 'border-[#C8102E]/50 bg-[#C8102E]/10' : ''}`}
            >
              <span className="w-6 h-6 rounded-full bg-gradient-to-br from-[#C8102E] to-[#D97706] text-[11px] font-bold text-white flex items-center justify-center">
                {user.fullName.charAt(0).toUpperCase()}
              </span>
              <span className="text-xs font-medium text-zinc-200 max-w-[120px] truncate">
                {user.fullName}
              </span>
            </NavLink>

            <button
              type="button"
              onClick={handleLogout}
              className="p-2 rounded-full text-zinc-400 hover:text-rose-300 hover:bg-rose-500/10 transition-colors cursor-pointer"
              title="Sign Out"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      <div className="app-content mx-auto w-full flex-1 flex gap-5 px-3 sm:px-6 pt-5 pb-12">
        {/* Desktop Glass Navigation Rail */}
        <aside className={`desktop-nav hidden lg:block shrink-0 transition-[width] duration-300 ${sidebarCollapsed ? 'w-[4.25rem]' : 'w-60'}`}>
          <div className="glass-panel rounded-2xl p-2.5 space-y-1 min-h-[calc(100vh-6.5rem)]">
            <div className={`flex items-center gap-2 px-2 py-2.5 mb-2 border-b border-white/[0.07] ${sidebarCollapsed ? 'justify-center' : 'justify-between'}`}>
              {!sidebarCollapsed && <div className="min-w-0">
                <p className="text-[9px] font-semibold uppercase tracking-[.16em] text-zinc-500">Institutional scope</p>
                <p className="text-xs font-medium text-amber-300/90 mt-1 truncate">
                {isSuperAdmin
                  ? 'University-Wide (KJU)'
                  : user.departmentNames.length > 0
                    ? user.departmentNames.join(', ')
                    : 'KJU Volunteer'}
                </p>
              </div>}
              <button type="button" onClick={() => setSidebarCollapsed((v) => !v)} aria-label={sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'} title={sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'} className="shrink-0 p-1.5 rounded-lg text-zinc-500 hover:text-white hover:bg-white/[.07] transition-colors">
                {sidebarCollapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
              </button>
            </div>
            {navItems.map((item, index) => {
              const group = item.to === '/dashboard' ? 'Workspace'
                : ['/departments', '/volunteers', '/convenors'].includes(item.to) ? 'Community'
                : ['/events', '/attendance', '/qr-scanner'].includes(item.to) ? 'Operations'
                : ['/batches', '/semesters', '/eligibility', '/credit-requirements'].includes(item.to) ? 'Academic'
                : ['/announcements', '/reports'].includes(item.to) ? 'Insights'
                : 'Administration';
              const previous = index > 0 ? navItems[index - 1] : null;
              const previousGroup = previous ? (previous.to === '/dashboard' ? 'Workspace'
                : ['/departments', '/volunteers', '/convenors'].includes(previous.to) ? 'Community'
                : ['/events', '/attendance', '/qr-scanner'].includes(previous.to) ? 'Operations'
                : ['/batches', '/semesters', '/eligibility'].includes(previous.to) ? 'Academic'
                : ['/announcements', '/reports'].includes(previous.to) ? 'Insights' : 'Administration') : '';
              return <React.Fragment key={item.to}>
                {!sidebarCollapsed && group !== previousGroup && <p className="nav-section-label">{group}</p>}
                <NavLink
                  to={item.to}
                  title={sidebarCollapsed ? item.label : undefined}
                  className={({ isActive }) => `nav-link flex items-center justify-between gap-2.5 ${sidebarCollapsed ? 'justify-center px-2' : 'px-3'} py-2.5 rounded-xl text-xs font-medium transition-all ${isActive ? 'bg-gradient-to-r from-[#C8102E]/25 to-[#C8102E]/5 text-white border border-[#C8102E]/40 shadow-[0_0_20px_-8px_rgba(200,16,46,0.7)]' : 'text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.05] border border-transparent'}`}
                  aria-label={sidebarCollapsed ? item.label : undefined}
                >
                  <span className={`flex items-center ${sidebarCollapsed ? 'justify-center' : 'gap-2.5'}`}>
                    {item.icon}{!sidebarCollapsed && item.label}
                  </span>
                  {!sidebarCollapsed && item.to === '/announcements' && unreadAnnouncements > 0 && <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-[#C8102E] text-white">{unreadAnnouncements}</span>}
                </NavLink>
              </React.Fragment>;
            })}
          </div>
        </aside>

        {/* Mobile Drawer */}
        <AnimatePresence>
          {mobileOpen && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-50 lg:hidden bg-black/70 backdrop-blur-sm"
              onClick={() => setMobileOpen(false)}
            >
              <motion.nav
                initial={{ x: -260 }}
                animate={{ x: 0 }}
                exit={{ x: -260 }}
                onClick={(e) => e.stopPropagation()}
                aria-label="Mobile navigation"
                className="w-72 h-full glass-mirror p-4 overflow-y-auto space-y-1"
              >
                <div className="flex items-center justify-between pb-3 mb-3 border-b border-white/10">
                  <div className="flex items-center gap-2.5">
                    <YrcLogo size={34} />
                    <span className="font-display font-bold text-sm text-white">YRC SYS 2.0</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setMobileOpen(false)}
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-white"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                {navItems.map((item) => (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    onClick={() => setMobileOpen(false)}
                    className={({ isActive }) =>
                      `flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-sm font-medium ${
                        isActive
                          ? 'bg-[#C8102E]/25 text-white border border-[#C8102E]/40'
                          : 'text-zinc-300 hover:bg-white/[0.06]'
                      }`
                    }
                  >
                    {item.icon}
                    {item.label}
                  </NavLink>
                ))}
              </motion.nav>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Main Viewport */}
        <main className="flex min-w-0 flex-1 flex-col">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={location.pathname} initial={{ opacity: 0, y: 7 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -5 }} transition={{ duration: 0.18 }} className="min-w-0 flex-1">
              {outlet}
            </motion.div>
          </AnimatePresence>
          <footer className="mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-white/[.07] pt-5 text-[10px] text-zinc-500">
            <div className="flex items-center gap-2.5"><YrcLogo size={20} /><span>YRC SYS 2.0 · Kristu Jayanti University</span></div>
            <span>Institutional service portal</span>
          </footer>
        </main>
      </div>
      {user.role === ROLES.VOLUNTEER && volunteerProfile && !volunteerProfile.blood_group && !bloodGroupDismissed && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/75 backdrop-blur-md p-4">
          <section role="dialog" aria-modal="true" aria-labelledby="blood-group-title" className="w-full max-w-md rounded-3xl border border-rose-400/20 bg-[#171316] p-6 shadow-2xl">
            <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-300">
              <span className="text-2xl">🩸</span>
            </div>
            <p className="text-[10px] font-semibold uppercase tracking-[.2em] text-rose-300">Blood Connect · KJU</p>
            <h2 id="blood-group-title" className="mt-2 text-xl font-bold text-white">Update your blood group</h2>
            <p className="mt-2 text-sm leading-6 text-zinc-400">Help the authorized YRC coordinators identify potential blood donors when an urgent request comes in. You can choose “Not known / Not tested” if you are unsure.</p>
            <label className="mt-5 block text-xs font-medium text-zinc-300">Your blood group
              <select value={bloodGroupDraft} onChange={(e) => setBloodGroupDraft(e.target.value)} className="mt-2 w-full rounded-xl border border-white/10 bg-white/[.06] px-3 py-3 text-sm text-white outline-none focus:border-rose-400/50">
                <option value="UNKNOWN" className="bg-zinc-900">Not known / Not tested</option>
                {['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'].map((group) => <option key={group} value={group} className="bg-zinc-900">{group}</option>)}
              </select>
            </label>
            <p className="mt-3 text-[11px] leading-5 text-zinc-500">Your details are used for YRC coordination. Sharing a blood group does not mean you have agreed to donate; any donation must be voluntary and medically assessed.</p>
            {bloodGroupError && <p role="alert" className="mt-3 text-xs text-rose-300">{bloodGroupError}</p>}
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => setBloodGroupDismissed(true)} className="rounded-full border border-white/10 px-4 py-2.5 text-xs font-semibold text-zinc-300 hover:bg-white/[.06]">Remind me later</button>
              <button type="button" disabled={bloodGroupSaving} onClick={() => void handleBloodGroupSave()} className="rounded-full bg-rose-600 px-5 py-2.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-60">{bloodGroupSaving ? 'Saving…' : 'Save blood group'}</button>
            </div>
          </section>
        </div>
      )}
      {(departmentNotice || departmentNoticeLoading || departmentNoticeError) && user.role === ROLES.VOLUNTEER && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/80 p-4 backdrop-blur-md">
          <section role="dialog" aria-modal="true" aria-labelledby="department-restructure-title" className="w-full max-w-lg rounded-3xl border border-rose-400/25 bg-[#171316] p-6 shadow-2xl">
            <p className="text-[10px] font-semibold uppercase tracking-[.2em] text-rose-300">Department update</p>
            <h2 id="department-restructure-title" className="mt-2 text-xl font-bold text-white">Department Update</h2>
            {departmentNoticeLoading && <p role="status" className="mt-3 text-sm text-zinc-300">Loading your department update…</p>}
            {departmentNotice && <>
              <p className="mt-3 text-sm leading-6 text-zinc-300">Your YRC department has been updated as part of the university&apos;s department restructuring.</p>
              <dl className="mt-4 grid gap-3 rounded-2xl border border-white/10 bg-white/[.03] p-4 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs font-medium text-zinc-400">Previous Department</dt>
                  <dd className="mt-1 font-semibold text-white">{departmentNotice.previous_department_name}</dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-zinc-400">New Department</dt>
                  <dd className="mt-1 font-semibold text-white">{departmentNotice.new_department_name}</dd>
                </div>
              </dl>
              <p className="mt-4 text-sm leading-6 text-zinc-300">Your existing registration, credits, attendance, activities, eligibility and certificates have been preserved. No action is required from you.</p>
            </>}
            {departmentNoticeError && <p role="alert" className="mt-3 text-sm text-rose-200">{departmentNoticeError}</p>}
            <div className="mt-6 flex justify-end">
              {departmentNotice ? (
                <button type="button" onClick={() => void acknowledgeDepartmentNotice()} disabled={departmentNoticeSaving} className="rounded-full bg-rose-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-60">
                  {departmentNoticeSaving ? 'Saving…' : 'Continue'}
                </button>
              ) : departmentNoticeError ? (
                <button type="button" onClick={() => void loadDepartmentNotice()} disabled={departmentNoticeLoading} className="rounded-full border border-white/15 px-4 py-2 text-sm text-white hover:bg-white/10 disabled:opacity-60">Retry</button>
              ) : null}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
