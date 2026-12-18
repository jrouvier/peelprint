// HTTP client for the PeelPrint API (DESIGN.md §5). No DOM.
//
// Every call resolves to the parsed JSON body or rejects with an ApiError
// carrying the server's `code` and message. POST and PUT always send
// Content-Type: application/json, which the server's CSRF check requires.

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'network', retryAfter = null, body = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    /** The whole JSON error object, for errors that carry more than a message. */
    this.body = body;
  }
}

async function request(method, path, body, { raw = null, signal, headers = null, etag = false } = {}) {
  const init = { method, headers: { ...(headers ?? {}) }, signal, cache: 'no-store' };
  if (raw) {
    init.headers['Content-Type'] = raw.type;
    init.body = raw.body;
  } else if (method === 'POST' || method === 'PUT') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError('The PeelPrint server cannot be reached.', { code: 'network' });
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const retry = Number(res.headers.get('Retry-After'));
    throw new ApiError((data && data.error) || `Request failed (${res.status})`, {
      status: res.status,
      code: (data && data.code) || 'http',
      retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
      body: data,
    });
  }
  // `etag: true` asks for the entity tag as well: { data, etag }.
  return etag ? { data, etag: res.headers.get('ETag') } : data;
}

const enc = encodeURIComponent;

export const api = {
  printers: () => request('GET', '/api/printers'),
  addPrinter: (body) => request('POST', '/api/printers', body),
  removePrinter: (id) => request('DELETE', `/api/printers/${enc(id)}`),
  refreshPrinter: (id) => request('POST', `/api/printers/${enc(id)}/refresh`, {}),
  putSettings: (id, patch) => request('PUT', `/api/printers/${enc(id)}/settings`, patch),
  jobs: (id, which = 'all') => request('GET', `/api/printers/${enc(id)}/jobs?which=${which}&limit=50`).then((d) => d.jobs),
  cancelJob: (id, job) => request('DELETE', `/api/printers/${enc(id)}/jobs/${enc(job)}`),
  print: (id, body) => request('POST', `/api/printers/${enc(id)}/print`, body),
  calibrate: (id, body) => request('POST', `/api/printers/${enc(id)}/calibrate`, body),
  templates: () => request('GET', '/api/templates').then((d) => d.templates),
  template: (slug) => request('GET', `/api/templates/${enc(slug)}`),
  /** A template and the entity tag it is stored under: { template, etag }. */
  templateWithEtag: (slug) => request('GET', `/api/templates/${enc(slug)}`, null, { etag: true })
    .then((r) => ({ template: r.data, etag: r.etag })),
  /**
   * Store a template. `ifMatch` (an entity tag) makes the save conditional on
   * nobody else having saved since; `create: true` (If-None-Match: *) refuses
   * to replace an existing template. Either failing is a 412 ApiError.
   * Resolves to the summary with `etag` filled in.
   */
  putTemplate: (slug, template, { ifMatch = null, create = false } = {}) => {
    const headers = {};
    if (ifMatch) headers['If-Match'] = ifMatch;
    if (create) headers['If-None-Match'] = '*';
    return request('PUT', `/api/templates/${enc(slug)}`, template, { headers, etag: true })
      .then((r) => ({ ...r.data, etag: r.data?.etag ?? r.etag ?? null }));
  },
  deleteTemplate: (slug) => request('DELETE', `/api/templates/${enc(slug)}`),
  uploadAsset: (file) => request('POST', '/api/assets', null, {
    raw: { type: file.type || 'application/octet-stream', body: file },
  }),
  stock: () => request('GET', '/api/stock').then((d) => d.stock),
  /** Fonts added on this server: { families, problems }. */
  fonts: () => request('GET', '/api/fonts'),
  history: (limit = 50) => request('GET', `/api/history?limit=${limit}`).then((d) => d.history),
  /**
   * The shared print queue. With the ETag of the last answer, resolves to
   * null when nothing changed (304), else to { items, count, max_items, etag }.
   */
  queue: async (etag = null) => {
    const res = await fetch('/api/queue', { cache: 'no-store', headers: etag ? { 'If-None-Match': etag } : {} })
      .catch(() => { throw new ApiError('The PeelPrint server cannot be reached.', { code: 'network' }); });
    if (res.status === 304) return null;
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(data?.error ?? `Request failed (${res.status})`, { status: res.status, code: data?.code ?? 'http' });
    return { ...data, etag: res.headers.get('ETag') };
  },
  addToQueue: (items) => request('POST', '/api/queue', { items }),
  replaceQueueItem: (id, item) => request('PUT', `/api/queue/${enc(id)}`, { item }),
  removeFromQueue: (id) => request('DELETE', `/api/queue/${enc(id)}`),
  clearQueue: () => request('DELETE', '/api/queue'),
};

/**
 * Call `fn` and, when the server answers 429, wait for Retry-After and try
 * again (up to `tries` times). Batch printing must pace itself this way or a
 * long batch fails partway (§8 rate limit).
 */
export async function withRetry(fn, { tries = 8, onWait } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 429 || attempt >= tries) throw e;
      const seconds = e.retryAfter ?? 1;
      if (onWait) onWait(seconds);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
  }
}
