import type { MaintenancePublicStatus } from '@yrc/shared';

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';

let inMemoryToken: string | null = null;
let pendingRequests = 0;
const loadingListeners = new Set<(loading: boolean) => void>();
const maintenanceListeners = new Set<(status: MaintenancePublicStatus) => void>();

export function subscribeToMaintenanceBlocked(
  listener: (status: MaintenancePublicStatus) => void,
): () => void {
  maintenanceListeners.add(listener);
  return () => {
    maintenanceListeners.delete(listener);
  };
}

function notifyMaintenanceBlocked(status: MaintenancePublicStatus) {
  maintenanceListeners.forEach((listener) => {
    try {
      listener(status);
    } catch (err) {
      console.error('Maintenance listener failed:', err);
    }
  });
}

function updatePendingRequests(delta: number) {
  pendingRequests = Math.max(0, pendingRequests + delta);
  const loading = pendingRequests > 0;
  loadingListeners.forEach((listener) => {
    try {
      listener(loading);
    } catch (err) {
      console.error('API loading listener failed:', err);
    }
  });
}

export function subscribeToApiLoading(listener: (loading: boolean) => void): () => void {
  loadingListeners.add(listener);
  try {
    listener(pendingRequests > 0);
  } catch (err) {
    console.error('API loading listener failed:', err);
  }
  return () => {
    loadingListeners.delete(listener);
  };
}

export async function withGlobalLoading<T>(operation: () => Promise<T>): Promise<T> {
  updatePendingRequests(1);
  try {
    return await operation();
  } finally {
    updatePendingRequests(-1);
  }
}

export function setAccessToken(token: string | null) {
  inMemoryToken = token;
}

export function getAccessToken(): string | null {
  return inMemoryToken;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export async function apiRequest<T = unknown>(
  path: string,
  options: RequestInit & { raw?: boolean } = {},
): Promise<T> {
  updatePendingRequests(1);
  try {
    const headers = new Headers(options.headers);
    if (inMemoryToken && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${inMemoryToken}`);
    }
    if (!(options.body instanceof FormData) && options.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    let res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers,
      credentials: 'include',
    });

    // Attempt silent refresh once on 401 except for login/register/refresh itself
    if (
      res.status === 401 &&
      !path.startsWith('/auth/login') &&
      !path.startsWith('/auth/register') &&
      !path.startsWith('/auth/refresh')
    ) {
      const refreshRes = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      });
      if (refreshRes.ok) {
        const refreshJson = await refreshRes.json();
        if (refreshJson?.data?.accessToken) {
          setAccessToken(refreshJson.data.accessToken);
          headers.set('Authorization', `Bearer ${refreshJson.data.accessToken}`);
          res = await fetch(`${API_BASE}${path}`, {
            ...options,
            headers,
            credentials: 'include',
          });
        }
      }
    }

    if (options.raw) {
      if (!res.ok) {
        throw new ApiError(res.status, 'REQUEST_FAILED', `Request failed with status ${res.status}`);
      }
      return res as unknown as T;
    }

    const json = await res.json().catch(() => null);
    if (res.status === 503 && json?.error?.code === 'MAINTENANCE_MODE_ACTIVE') {
      const m = json?.error?.details?.maintenance as MaintenancePublicStatus | undefined;
      if (m) {
        notifyMaintenanceBlocked(m);
      }
    }
    if (!res.ok || !json?.success) {
      throw new ApiError(
        res.status,
        json?.error?.code ?? 'REQUEST_FAILED',
        json?.error?.message ?? `Request failed (${res.status})`,
        json?.error?.details,
      );
    }

    return json.data as T;
  } finally {
    updatePendingRequests(-1);
  }
}

export const api = {
  get: <T = unknown>(path: string) => apiRequest<T>(path, { method: 'GET' }),
  download: async (path: string) => {
    const response = await apiRequest<Response>(path, { method: 'GET', raw: true });
    return response.blob();
  },
  post: <T = unknown>(path: string, body?: unknown) =>
    apiRequest<T>(path, {
      method: 'POST',
      body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
    }),
  put: <T = unknown>(path: string, body?: unknown) =>
    apiRequest<T>(path, {
      method: 'PUT',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  patch: <T = unknown>(path: string, body?: unknown) =>
    apiRequest<T>(path, {
      method: 'PATCH',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  delete: <T = unknown>(path: string, body?: unknown) =>
    apiRequest<T>(path, {
      method: 'DELETE',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
};
