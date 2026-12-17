import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { AuthenticatedUser } from '@yrc/shared';
import { ApiError, api, setAccessToken } from '../lib/api';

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
      }
      if (err instanceof ApiError) throw err;
      throw new Error('Sign-in reached the server, but the account session could not be loaded. Check the API and database setup, then try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshUser().catch(() => {
      // A missing session during initial app startup is expected; login surfaces failures explicitly.
    });
  }, [refreshUser]);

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
      value={{ user, volunteerProfile, loading, login, register, logout, refreshUser, hasPermission }}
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
