// The only place the app talks to the server over fetch or EventSource (ESLint holds
// every other module to that). No DOM or state imports, so it is testable on its own.
// See ADR/api-client.md.

// A request that failed. `status` is the HTTP status; `data` is the decoded body, or
// null when it wasn't JSON — a 409 from /api/prompts carries the current copy there.
export class ApiError extends Error {
  constructor(message, status, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

// routes/decorators.requires_output_storage: the encrypted volume isn't mounted yet.
export function isStorageLocked(err) {
  return err instanceof ApiError && err.status === 503;
}

// The pages that remember a login (CHAT_PAGES in routes/decorators.py).
const CHAT_PAGES = ['/chat', '/desktop'];

// Where to sign in again. Those pages reload themselves: the server signs in with the login it
// remembers, or goes to the login page if there is none.
export function loginUrl() {
  const { pathname } = window.location;
  return CHAT_PAGES.includes(pathname) ? pathname : '/login';
}

// login_required answers with a 302 to /login (for /api/* too), and fetch follows
// redirects transparently — so an expired session arrives as the login page with
// status 200. A literal 401 is not that: /api/change-password uses it for a wrong
// current password.
function leaveIfSessionExpired(r) {
  if (r.redirected && new URL(r.url).pathname === '/login') {
    if (typeof window !== 'undefined') window.location.href = loginUrl();
    throw new ApiError('Session expired — please log in again', 401);
  }
}

// fetch, plus `json` (sent as the body, POST unless told otherwise) and the session
// check. Resolves to the Response whatever its status.
export async function apiFetch(url, { json, ...init } = {}) {
  if (json !== undefined) {
    init = {
      method: 'POST',
      ...init,
      headers: { 'Content-Type': 'application/json', ...init.headers },
      body: JSON.stringify(json),
    };
  }
  const r = await fetch(url, init);
  leaveIfSessionExpired(r);
  return r;
}

// Parse a Response as JSON, degrading gracefully when the body isn't JSON (e.g. a
// gunicorn/proxy timeout page or an empty body).
async function decode(r) {
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    const snippet = text.trim().slice(0, 120);
    throw new ApiError(
      r.ok
        ? `Server returned a non-JSON response${snippet ? ': ' + snippet : ''}`
        : `Request failed (HTTP ${r.status})${snippet ? ': ' + snippet : ''}`,
      r.status
    );
  }
}

function failure(r, data, fallback) {
  return new ApiError((data && data.error) || fallback || `Request failed (HTTP ${r.status})`,
                      r.status, data);
}

// A JSON request. Resolves to the decoded body; throws ApiError on a non-2xx status,
// a non-JSON body or a body carrying `error`. `fallback` is the message when the
// server gives none. `errorInBody` accepts a 2xx body with `error`, for an endpoint
// that returns it beside its data (/api/loras).
export async function api(url, { fallback, errorInBody = false, ...options } = {}) {
  const r = await apiFetch(url, options);
  const data = await decode(r);
  if (!r.ok || (!errorInBody && data && data.error)) throw failure(r, data, fallback);
  return data;
}

// A download. Resolves to {blob, response}; a non-2xx throws like api().
export async function apiBlob(url, options) {
  const r = await apiFetch(url, options);
  if (!r.ok) throw failure(r, await decode(r));
  return { blob: await r.blob(), response: r };
}

// Best-effort: a job that has already ended is not worth reporting.
export function cancelJob(jobId) {
  return api(`/api/cancel/${encodeURIComponent(jobId)}`, { method: 'POST' }).catch(() => {});
}

const TERMINAL_TYPES = new Set(['done', 'error', 'cancelled']);

// Watches /api/progress/<jobId>, calling handlers[msg.type](msg) for each event
// (progress, tick, done, error, cancelled, caught_up, …); types without a handler are
// ignored. The stream is closed before a terminal event's handler runs. A connection
// failure closes it and calls handlers.lost() — handlers.error is the job's own error.
// Nothing is delivered after close().
export function streamJob(jobId, handlers) {
  const es = new EventSource(`/api/progress/${encodeURIComponent(jobId)}`);
  let open = true;
  const close = () => {
    open = false;
    es.close();
  };
  es.onmessage = e => {
    if (!open) return;
    const msg = JSON.parse(e.data);
    if (TERMINAL_TYPES.has(msg.type)) close();
    if (Object.hasOwn(handlers, msg.type)) handlers[msg.type](msg);
  };
  es.onerror = () => {
    if (!open) return;
    close();
    if (handlers.lost) handlers.lost();
  };
  return { close };
}
