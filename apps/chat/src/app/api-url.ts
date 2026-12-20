import { API_PATHS } from '@shared/api-paths';

export function getApiUrl(): string {
  const env = typeof __API_URL__ !== 'undefined' ? __API_URL__ : '';
  if (env) return env.replace(/\/$/, '');
  return '';
}

export function buildApiUrl(path: string): string {
  const env = getApiUrl();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const basePrefix = typeof window !== 'undefined' ? ((window as any).__BASENAME__ || '') : '';
  const base = env || basePrefix || '';
  if (base) return `${base}${path.startsWith('/') ? path : `/${path}`}`;
  return path.startsWith('/') ? path : `/${path}`;
}

export async function apiRequest(path: string, options: RequestInit = {}): Promise<Response> {
  const url = buildApiUrl(path);
  const token = getAuthTokenForRequest();
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && path !== API_PATHS.AUTH_LOGIN) {
    clearToken();
    window.location.reload();
  }
  return res;
}

export function isChatModelLocked(): boolean {
  const v = typeof __LOCK_CHAT_MODEL__ !== 'undefined' ? __LOCK_CHAT_MODEL__ : '';
  return (
    typeof v === 'string' &&
    v.length > 0 &&
    v !== 'false' &&
    v !== '0'
  );
}

export function getWsUrl(): string {
  const env = getApiUrl();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const basePrefix = typeof window !== 'undefined' ? ((window as any).__BASENAME__ || '') : '';
  
  if (env) {
    const wsProtocol = env.startsWith('https') ? 'wss' : 'ws';
    const host = env.replace(/^https?:\/\//, '');
    return `${wsProtocol}://${host}`;
  }
  
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}${basePrefix}`;
}

export const TOKEN_STORAGE_KEY = 'agent_password';

export const NO_PASSWORD_SENTINEL = '__no_password__';

export function getToken(): string {
  return localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
}

export function setToken(value: string): void {
  if (value) {
    localStorage.setItem(TOKEN_STORAGE_KEY, value);
  } else {
    localStorage.setItem(TOKEN_STORAGE_KEY, NO_PASSWORD_SENTINEL);
  }
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
}

export function isAuthenticated(): boolean {
  return getToken() !== '';
}

export function getAuthTokenForRequest(): string {
  const t = getToken();
  return t === NO_PASSWORD_SENTINEL ? '' : t;
}

const EXCEPTION_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*Exception$/;

function firstText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value)) {
    return value.map(firstText).find((item): item is string => !!item);
  }
  return undefined;
}

/** Picks a reader-facing login error, never a server exception class name. */
export function loginErrorMessage(data: {
  message?: unknown;
  error?: unknown;
}): string | undefined {
  const message = firstText(data.message);
  if (message && !EXCEPTION_NAME_PATTERN.test(message)) return message;
  const error = firstText(data.error);
  if (error && !EXCEPTION_NAME_PATTERN.test(error)) return error;
  return undefined;
}

export async function loginWithPassword(
  password: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await apiRequest(API_PATHS.AUTH_LOGIN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const data = (await res.json()) as {
      success?: boolean;
      token?: string;
      error?: unknown;
      message?: unknown;
    };
    if (res.ok && data.success) {
      setToken(data.token ?? '');
      return { success: true };
    }
    return { success: false, error: loginErrorMessage(data) };
  } catch {
    return { success: false, error: 'Connection error. Please try again.' };
  }
}
