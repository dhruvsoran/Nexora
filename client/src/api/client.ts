import axios, { AxiosError, InternalAxiosRequestConfig } from 'axios';
import { useAuthStore } from '../store/auth';

// In dev the Vite proxy forwards /api to the API; in prod set VITE_API_URL
// (e.g. Render) so the browser talks directly to the API origin.
export const API_ORIGIN = (import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '');

export const api = axios.create({
  baseURL: `${API_ORIGIN}/api`,
  withCredentials: true,
});

api.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const token = useAuthStore.getState().accessToken;
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

let refreshPromise: Promise<string | null> | null = null;

const NO_REFRESH = ['/auth/login', '/auth/register', '/auth/refresh', '/auth/logout'];

/** Shares one in-flight refresh between every caller (axios interceptor and socket reconnects). */
export function refreshAccessToken(): Promise<string | null> {
  refreshPromise = refreshPromise ?? doRefresh().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function doRefresh(): Promise<string | null> {
  try {
    const { data } = await axios.post(`${API_ORIGIN}/api/auth/refresh`, null, { withCredentials: true });
    useAuthStore.getState().setAccessToken(data.data.accessToken);
    if (data.data.user) useAuthStore.getState().setUser(data.data.user);
    return data.data.accessToken as string;
  } catch {
    return null;
  }
}

api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const original = error.config as InternalAxiosRequestConfig & { _retry?: boolean };
    const status = error.response?.status;

    // Only the credential endpoints themselves skip the refresh; /auth/me must refresh like any other call.
    if (status === 401 && original && !original._retry && !NO_REFRESH.some((p) => original.url?.includes(p))) {
      original._retry = true;
      const token = await refreshAccessToken();

      if (token) {
        original.headers.Authorization = `Bearer ${token}`;
        return api(original);
      }
      useAuthStore.getState().logout();
    }
    return Promise.reject(error);
  }
);

export function errorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { message?: string } | undefined;
    return data?.message ?? err.message;
  }
  return err instanceof Error ? err.message : 'Something went wrong';
}