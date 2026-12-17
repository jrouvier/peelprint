// A small client for a running PeelPrint server's HTTP API (DESIGN.md §5).
//
// It behaves like a script, not a browser page: no Origin or Referer header,
// which the server's CSRF check accepts from non-browser clients, and
// Content-Type: application/json on every request with a body. The Host
// header comes from PEELPRINT_URL, so that name must be one the server
// accepts (localhost, its own host names, an IP address, or allowed_hosts).

export class PeelPrintError extends Error {
  constructor(message, { status = 0, code = 'network', retryAfter = null, body = null, etag = null } = {}) {
    super(message);
    this.name = 'PeelPrintError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.body = body;
    this.etag = etag;
  }
}

const enc = encodeURIComponent;

export class PeelPrintClient {
  /** opts: { url, user?, password?, fetch? } */
  constructor({ url, user = null, password = null, fetch: fetchImpl = globalThis.fetch } = {}) {
    if (!url) throw new Error('PeelPrint URL is required (PEELPRINT_URL)');
    this.base = new URL(url.endsWith('/') ? url : `${url}/`);
    this.fetch = fetchImpl;
    this.auth = user != null && password != null
      ? `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`
      : null;
  }

  async request(method, path, { body, headers = {}, raw = false } = {}) {
    const init = { method, headers: { Accept: 'application/json', ...headers } };
    if (this.auth) init.headers.Authorization = this.auth;
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const url = new URL(path.replace(/^\//, ''), this.base);
    let res;
    try {
      res = await this.fetch(url, init);
    } catch (e) {
      throw new PeelPrintError(`The PeelPrint server at ${this.base.origin} cannot be reached: ${e.cause?.message ?? e.message}`);
    }
    if (raw && res.ok) return res;
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const retry = Number(res.headers.get('Retry-After'));
      throw new PeelPrintError((data && data.error) || `PeelPrint answered ${res.status} ${res.statusText}`, {
        status: res.status,
        code: (data && data.code) || 'http',
        retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
        body: data,
        etag: res.headers.get('ETag'),
      });
    }
    return { data, etag: res.headers.get('ETag') };
  }

  async get(path) { return (await this.request('GET', path)).data; }

  printers() { return this.get('/api/printers').then((d) => d.printers); }
  templates() { return this.get('/api/templates').then((d) => d.templates); }
  async template(slug) {
    const r = await this.request('GET', `/api/templates/${enc(slug)}`);
    return { template: r.data, etag: r.etag };
  }
  /** opts: { ifMatch, create } as in the web app's api.putTemplate. */
  async putTemplate(slug, template, { ifMatch = null, create = false } = {}) {
    const headers = {};
    if (ifMatch) headers['If-Match'] = ifMatch;
    if (create) headers['If-None-Match'] = '*';
    const r = await this.request('PUT', `/api/templates/${enc(slug)}`, { body: template, headers });
    return { ...r.data, etag: r.data?.etag ?? r.etag };
  }
  async asset(hash) {
    const res = await this.request('GET', `/api/assets/${enc(hash)}`, { raw: true });
    return Buffer.from(await res.arrayBuffer());
  }
  /** Fonts installed on the server: { families, problems }. */
  fonts() { return this.get('/api/fonts'); }
  /** The bytes of one installed font, by the URL path /api/fonts lists. */
  async fontFile(path) {
    const res = await this.request('GET', path, { raw: true });
    return Buffer.from(await res.arrayBuffer());
  }
  queue() { return this.get('/api/queue'); }
  addToQueue(items) { return this.request('POST', '/api/queue', { body: { items } }).then((r) => r.data); }
  removeFromQueue(id) { return this.request('DELETE', `/api/queue/${enc(id)}`).then((r) => r.data); }

  /** Print one prepared body; waits out the server's rate limit (429) a few times. */
  async print(printerId, body, { tries = 8 } = {}) {
    for (let attempt = 1; ; attempt++) {
      try {
        return (await this.request('POST', `/api/printers/${enc(printerId)}/print`, { body })).data;
      } catch (e) {
        if (e.status !== 429 || attempt >= tries) throw e;
        await new Promise((r) => setTimeout(r, (e.retryAfter ?? 1) * 1000));
      }
    }
  }
}
