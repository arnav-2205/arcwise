'use client';
// A fetch wrapper that keeps the HTTP status, so the UI can tell "not found" from "server error" and treat a
// missing endpoint (404/405 on an action) as "not supported by this server" instead of a crash.
// lib/client.ts `api` is left unchanged; this is additive.

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function request<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      ...init,
      headers: { ...(init?.json !== undefined ? { 'content-type': 'application/json' } : {}), ...init?.headers },
      body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
    });
  } catch {
    throw new HttpError('Could not reach the server. Check your connection and try again.', 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError((data as { error?: string }).error ?? `Request failed (${res.status})`, res.status);
  return data as T;
}

/** The endpoint does not exist on this server (yet). */
export const isUnsupported = (e: unknown) => e instanceof HttpError && (e.status === 404 || e.status === 405 || e.status === 501);
