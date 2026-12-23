import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  MAINTENANCE_DEFAULTS,
  ROLES,
  type AuthenticatedUser,
  type MaintenancePublicStatus,
} from '@yrc/shared';
import {
  ApiError,
  api,
  setAccessToken,
  subscribeToMaintenanceBlocked,
} from '../lib/api';

interface VolunteerProfileSummary {
  id: string;
  full_name: string;
  registration_number: string;
  course: string;
  email: string;
  mobile_number: string;
  gender: string | null;
  blood_group: string | null;
  blood_connect_contact_consent: boolean;
  qr_token: string;
  account_status: string;
  department_id: string;
  department_name: string;
  department_code: string;
  batch_id: string;
  batch_code: string;
  batch_name: string;
  semester_id: string;
  semester_number: number;
  semester_label: string;
  batch_semester_id: string;
}

interface AuthContextValue {
  user: AuthenticatedUser | null;
  volunteerProfile: VolunteerProfileSummary | null;
  loading: boolean;
  maintenanceStatus: MaintenancePublicStatus | null;
  maintenanceChecking: boolean;
  refreshMaintenanceStatus: () => Promise<MaintenancePublicStatus | null>;
  login: (email: string, password: string) => Promise<void>;
  register: (payload: Record<string, unknown> & { confirmPassword: string; termsAccepted: boolean }) => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  hasPermission: (perm: string) => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthenticatedUser | null>(null);
  const [volunteerProfile, setVolunteerProfile] = useState<VolunteerProfileSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [maintenanceStatus, setMaintenanceStatus] = useState<MaintenancePublicStatus | null>(null);
  const [maintenanceChecking, setMaintenanceChecking] = useState(false);

  const refreshMaintenanceStatus = useCallback(async () => {
    setMaintenanceChecking(true);
    try {
      const status = await api.get<MaintenancePublicStatus>('/maintenance/status');
      setMaintenanceStatus(status);
      return status;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'MAINTENANCE_STATE_UNAVAILABLE') {
        const failSafeStatus: MaintenancePublicStatus = {
          isEnabled: true,
          headline: MAINTENANCE_DEFAULTS.headline,
          description:
            'System maintenance verification is temporarily unavailable. Access is restricted safely while our team checks platform status.',
          footer: MAINTENANCE_DEFAULTS.footer,
          expectedReturnAt: null,
        };
        setMaintenanceStatus(failSafeStatus);
        return failSafeStatus;
      }
      return null;
    } finally {
      setMaintenanceChecking(false);
    }
  }, []);

  const refreshUser = useCallback(async () => {
    try {
      const data = await api.get<{
        user: AuthenticatedUser;
        volunteerProfile: VolunteerProfileSummary | null;
      }>('/auth/me');
      setUser(data.user);
      setVolunteerProfile(data.volunteerProfile);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setUser(null);
        setVolunteerProfile(null);
        setAccessToken(null);
      } else if (err instanceof ApiError && err.code === 'MAINTENANCE_MODE_ACTIVE') {
        setUser(null);
        setVolunteerProfile(null);
        setAccessToken(null);
        return;
      }
      if (err instanceof ApiError) throw err;
      throw new Error('Sign-in reached the server, but the account session could not be loaded. Check the API and database setup, then try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeToMaintenanceBlocked((blockedStatus) => {
      setMaintenanceStatus(blockedStatus);
      setUser((prev) => (prev?.role === ROLES.SUPER_ADMIN ? prev : null));
      setVolunteerProfile((prev) => (user?.role === ROLES.SUPER_ADMIN ? prev : null));
    });
    return unsubscribe;
  }, [user?.role]);

  useEffect(() => {
    void refreshMaintenanceStatus();
    refreshUser().catch(() => {
      // Missing session during initial startup is expected
    });
  }, [refreshMaintenanceStatus, refreshUser]);

  const login = async (email: string, password: string) => {
    const data = await api.post<{ accessToken: string; user: AuthenticatedUser }>('/auth/login', {
      email,
      password,
    });
    setAccessToken(data.accessToken);
    setUser(data.user);
    setVolunteerProfile(null);
    try {
      await refreshUser();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) throw err;
      setUser(data.user);
      setVolunteerProfile(null);
    }
  };

  const register = async ({
    confirmPassword,
    termsAccepted,
    ...payload
  }: Record<string, unknown> & { confirmPassword: string; termsAccepted: boolean }) => {
    const registrationPayload: Record<string, unknown> = { ...payload, confirmPassword, termsAccepted };
    if (registrationPayload.batchId === '') delete registrationPayload.batchId;
    await api.post('/auth/register', registrationPayload);
  };

  const logout = async () => {
    try {
      await api.post('/auth/logout');
    } finally {
      setAccessToken(null);
      setUser(null);
      setVolunteerProfile(null);
    }
  };

  const hasPermission = useCallback(
    (perm: string) => {
      if (!user) return false;
      if (user.role === 'SUPER_ADMIN') return true;
      return user.permissions.includes(perm);
    },
    [user],
  );

  return (
    <AuthContext.Provider
      value={{
        user,
        volunteerProfile,
        loading,
        maintenanceStatus,
        maintenanceChecking,
        refreshMaintenanceStatus,
        login,
        register,
        logout,
        refreshUser,
        hasPermission,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
