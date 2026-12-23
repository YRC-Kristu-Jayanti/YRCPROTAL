import React, { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { PERMISSIONS, ROLES } from '@yrc/shared';
import { AppShell } from './components/layout/AppShell';
import { InitialLoadingScreen } from './components/ui/InitialLoadingScreen';
import { AuthProvider, useAuth } from './context/AuthContext';
import { subscribeToApiLoading } from './lib/api';

class PageErrorBoundary extends React.Component<
  React.PropsWithChildren,
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div role="alert" className="min-h-[60vh] flex flex-col items-center justify-center gap-4 text-center text-zinc-300">
          <p>This page could not be loaded.</p>
          <button type="button" onClick={() => window.location.reload()} className="rounded-full border border-white/15 px-4 py-2 text-sm hover:bg-white/10">
            Reload application
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

const AnnouncementsPage = lazy(() => import('./pages/AnnouncementsPage').then((m) => ({ default: m.AnnouncementsPage })));
const AttendancePage = lazy(() => import('./pages/AttendancePage').then((m) => ({ default: m.AttendancePage })));
const BatchesPage = lazy(() => import('./pages/BatchesPage').then((m) => ({ default: m.BatchesPage })));
const BloodConnectPage = lazy(() => import('./pages/BloodConnectPage').then((m) => ({ default: m.BloodConnectPage })));
const DashboardPage = lazy(() => import('./pages/DashboardPage').then((m) => ({ default: m.DashboardPage })));
const ConvenorsPage = lazy(() => import('./pages/ConvenorsPage').then((m) => ({ default: m.ConvenorsPage })));
const CreditRequirementManagementPage = lazy(() => import('./pages/CreditRequirementManagementPage').then((m) => ({ default: m.CreditRequirementManagementPage })));
const DepartmentsPage = lazy(() => import('./pages/DepartmentsPage').then((m) => ({ default: m.DepartmentsPage })));
const EligibilityPage = lazy(() => import('./pages/EligibilityPage').then((m) => ({ default: m.EligibilityPage })));
const EventDetailsPage = lazy(() => import('./pages/EventDetailsPage').then((m) => ({ default: m.EventDetailsPage })));
const EventsPage = lazy(() => import('./pages/EventsPage').then((m) => ({ default: m.EventsPage })));
const ForgotPasswordPage = lazy(() => import('./pages/ForgotPasswordPage').then((m) => ({ default: m.ForgotPasswordPage })));
const LoginPage = lazy(() => import('./pages/LoginPage').then((m) => ({ default: m.LoginPage })));
const MaintenancePage = lazy(() => import('./pages/MaintenancePage').then((m) => ({ default: m.MaintenancePage })));
const ProfilePage = lazy(() => import('./pages/ProfilePage').then((m) => ({ default: m.ProfilePage })));
const QrScannerPage = lazy(() => import('./pages/QrScannerPage').then((m) => ({ default: m.QrScannerPage })));
const RegisterPage = lazy(() => import('./pages/RegisterPage').then((m) => ({ default: m.RegisterPage })));
const RegistrationStatusPage = lazy(() => import('./pages/RegistrationStatusPage').then((m) => ({ default: m.RegistrationStatusPage })));
const ReportsPage = lazy(() => import('./pages/ReportsPage').then((m) => ({ default: m.ReportsPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const UsersPage = lazy(() => import('./pages/UsersPage').then((m) => ({ default: m.UsersPage })));
const PasswordResetsPage = lazy(() => import('./pages/PasswordResetsPage').then((m) => ({ default: m.PasswordResetsPage })));
const VolunteersPage = lazy(() => import('./pages/VolunteersPage').then((m) => ({ default: m.VolunteersPage })));

function ProtectedRoute({
  children,
  requiredPermission,
  disallowVolunteer,
  superAdminOnly,
}: {
  children: React.ReactNode;
  requiredPermission?: string | string[];
  disallowVolunteer?: boolean;
  superAdminOnly?: boolean;
}) {
  const { user, loading, hasPermission } = useAuth();

  if (loading) {
    return null;
  }

  if (!user) return <Navigate to="/login" replace />;
  if (superAdminOnly && user.role !== ROLES.SUPER_ADMIN) {
    return <Navigate to="/dashboard" replace />;
  }
  if (disallowVolunteer && user.role === ROLES.VOLUNTEER) {
    return <Navigate to="/dashboard" replace />;
  }
  if (requiredPermission) {
    const perms = Array.isArray(requiredPermission) ? requiredPermission : [requiredPermission];
    if (!perms.some((p) => hasPermission(p))) {
      return <Navigate to="/dashboard" replace />;
    }
  }
  return <>{children}</>;
}

function PublicOnlyRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (user) return <Navigate to="/dashboard" replace />;
  return <>{children}</>;
}

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <PageErrorBoundary>
        <InitialLoadingGate />
        <Suspense fallback={<div role="status" className="min-h-[60vh] flex items-center justify-center"><div className="glass-panel rounded-full px-5 py-3 text-xs text-zinc-300"><span className="mr-2 inline-block h-2 w-2 animate-pulse rounded-full bg-rose-400" />Loading YRC SYS 2.0…</div></div>}>
          <AppRoutesWithMaintenanceGate />
        </Suspense>
        </PageErrorBoundary>
      </BrowserRouter>
    </AuthProvider>
  );
}

function AppRoutesWithMaintenanceGate() {
  const {
    user,
    loading,
    maintenanceStatus,
    maintenanceChecking,
    refreshMaintenanceStatus,
  } = useAuth();
  const location = useLocation();

  const isSuperAdmin = user?.role === ROLES.SUPER_ADMIN;
  const isRecoveryLogin =
    location.pathname === '/login' &&
    new URLSearchParams(location.search).get('recovery') === '1';

  if (!loading && maintenanceStatus?.isEnabled && !isSuperAdmin && !isRecoveryLogin) {
    return (
      <MaintenancePage
        status={maintenanceStatus}
        checkingStatus={maintenanceChecking}
        onRetryStatus={() => {
          void refreshMaintenanceStatus();
        }}
      />
    );
  }

  return (
    <>
      {isSuperAdmin && maintenanceStatus?.isEnabled && (
        <div
          role="status"
          className="sticky top-0 z-50 border-b border-amber-500/35 bg-[#1B0B10]/95 px-4 py-2 text-center text-xs text-amber-200 backdrop-blur-md"
        >
          <span className="font-semibold text-amber-300">Maintenance Mode is ACTIVE</span> — Non-Super Admin access is restricted.{' '}
          <Link to="/settings" className="underline font-semibold text-white hover:text-amber-200">
            Manage in System Settings →
          </Link>
        </div>
      )}
      <Routes>
          <Route path="/login" element={<PublicOnlyRoute><LoginPage /></PublicOnlyRoute>} />
          <Route path="/register" element={<PublicOnlyRoute><RegisterPage /></PublicOnlyRoute>} />
          <Route path="/register/track" element={<PublicOnlyRoute><RegistrationStatusPage /></PublicOnlyRoute>} />
          <Route path="/forgot-password" element={<PublicOnlyRoute><ForgotPasswordPage /></PublicOnlyRoute>} />

          <Route
            path="/"
            element={
              <ProtectedRoute>
                <AppShell />
              </ProtectedRoute>
            }
          >
            <Route index element={<Navigate to="/dashboard" replace />} />
            <Route path="dashboard" element={<DashboardPage />} />
            <Route path="convenors" element={<ProtectedRoute disallowVolunteer><ConvenorsPage /></ProtectedRoute>} />
            <Route
              path="departments"
              element={
                <ProtectedRoute disallowVolunteer>
                  <DepartmentsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="volunteers"
              element={
                <ProtectedRoute requiredPermission={[PERMISSIONS.VOLUNTEERS_VIEW_ALL, PERMISSIONS.VOLUNTEERS_VIEW_DEPT]}>
                  <VolunteersPage />
                </ProtectedRoute>
              }
            />
            <Route path="batches" element={<ProtectedRoute requiredPermission={[PERMISSIONS.BATCHES_MANAGE, PERMISSIONS.VOLUNTEERS_VIEW_ALL, PERMISSIONS.VOLUNTEERS_VIEW_DEPT, PERMISSIONS.ELIGIBILITY_CONFIGURE_RULES]}><BatchesPage /></ProtectedRoute>} />
            <Route path="academic" element={<Navigate to="/batches" replace />} />
            <Route path="semesters" element={<Navigate to="/batches" replace />} />
            <Route path="events" element={<EventsPage />} />
            <Route path="events/:id" element={<EventDetailsPage />} />
            <Route path="attendance" element={<AttendancePage />} />
            <Route
              path="qr-scanner"
              element={
                <ProtectedRoute requiredPermission={PERMISSIONS.ATTENDANCE_SCAN_QR}>
                  <QrScannerPage />
                </ProtectedRoute>
              }
            />
            <Route path="eligibility" element={<EligibilityPage />} />
            <Route path="credit-requirements" element={<ProtectedRoute requiredPermission={PERMISSIONS.ELIGIBILITY_CONFIGURE_RULES}><CreditRequirementManagementPage /></ProtectedRoute>} />
            <Route path="announcements" element={<AnnouncementsPage />} />
            <Route
              path="reports"
              element={
                <ProtectedRoute requiredPermission={[PERMISSIONS.REPORTS_EXPORT_UNIVERSITY, PERMISSIONS.REPORTS_EXPORT_DEPARTMENT]}>
                  <ReportsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="users"
              element={
                <ProtectedRoute requiredPermission={[PERMISSIONS.USERS_MANAGE, PERMISSIONS.USERS_DELETE_ASSIGNED]}>
                  <UsersPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="password-resets"
              element={
                <ProtectedRoute requiredPermission={PERMISSIONS.USERS_RESET_PASSWORDS}>
                  <PasswordResetsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="settings"
              element={
                <ProtectedRoute requiredPermission={[PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.AUDIT_LOGS_VIEW]}>
                  <SettingsPage />
                </ProtectedRoute>
              }
            />
            <Route path="blood-connect" element={<ProtectedRoute requiredPermission={PERMISSIONS.BLOOD_CONNECT_VIEW}><BloodConnectPage /></ProtectedRoute>} />
            <Route path="profile" element={<ProfilePage />} />
          </Route>

          <Route path="*" element={<Navigate to="/dashboard" replace />} />
        </Routes>
    </>
  );
}

function InitialLoadingGate() {
  const { loading } = useAuth();
  const location = useLocation();
  const [apiLoading, setApiLoading] = useState(false);
  const [navigationLoading, setNavigationLoading] = useState(false);

  useEffect(() => subscribeToApiLoading(setApiLoading), []);
  useLayoutEffect(() => {
    setNavigationLoading(true);
    const frame = window.requestAnimationFrame(() => setNavigationLoading(false));
    return () => window.cancelAnimationFrame(frame);
  }, [location.key]);

  return (
    <InitialLoadingScreen
      loading={loading || apiLoading || navigationLoading}
      mode={loading ? 'intro' : 'transition'}
    />
  );
}

export default App;
