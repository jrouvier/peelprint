# Security

PeelPrint is meant for a trusted LAN. Out of the box it has no login, and it
serves plain HTTP only.

**Before exposing it beyond a trusted LAN, put it behind a reverse proxy that
terminates TLS and authenticates users.**

Without authentication, anyone who can reach the port can print, cancel jobs
and change templates and settings. Adding a printer makes the server send IPP
requests to a host and port of the caller's choosing, so by default it is only
possible until the first printer exists (`allow_ui_printers`).

What the server does itself:

- **Optional basic auth** for one user (`auth` in the config; hash made by
  `peelprint hash-password`, PBKDF2-SHA256). Failed attempts are throttled per
  client address. Basic auth sends the password with every request, so use it
  only behind TLS. `/healthz` is exempt so health checks keep working.
- **CSRF defence.** A request that changes anything is refused unless its
  `Origin` header (or `Referer`, when there is no `Origin`) names the same
  host and port as its `Host` header, or matches `trusted_origins`. Requests
  with neither header, such as those from `curl` and scripts, are accepted
  unless the browser-only `Sec-Fetch-Site` header marks them as cross-site.
  `POST` and `PUT` bodies must be `application/json` (image uploads may also
  be raw image bytes), which an HTML form cannot send.
- **Host check (DNS rebinding).** Every request except `/healthz` must carry a
  `Host` header that is an IP address or one of the server's own names (see
  `allowed_hosts`); the port is not compared. Anything else is refused with
  `421` and the code `host_not_allowed`, and the log names the host to add.
  Without this, a web page on another site could point its own domain at
  PeelPrint's address and talk to it as if it were same-origin.
- **Adding printers.** `POST /api/printers` is governed by `allow_ui_printers`
  (`403`, code `printers_locked`, when closed), takes only `ipp://` and
  `ipps://` URIs, and stops at 8 printers. When a printer cannot be reached,
  the API reports only a category (`connection refused`, `timed out`,
  `host not found`, `TLS error`, `connection failed`, `not an IPP printer` or
  `printer returned an IPP error: <status>`). The full error is in the server
  log, which is where to look when a printer will not connect.
- **No shell.** Request handling never starts a subprocess. Printing is done by
  a built-in IPP client.
- **Validated paths.** Template slugs must match `^[a-z0-9][a-z0-9-]{0,63}$`
  and assets are addressed only by SHA-256 hash.
- **Uploads.** Images are identified by their magic bytes (PNG, JPEG, GIF,
  WebP, SVG; 5 MB at most). SVG is never served as `image/svg+xml`; it is
  returned as a download and rasterised by the browser.
- **Headers.** Every response carries
  `Content-Security-Policy: default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'`
  and `X-Content-Type-Options: nosniff`. Uploaded images are served with a
  stricter policy (`default-src 'none'; sandbox`). Nothing is loaded from a
  CDN.
- **Limits.** Request bodies are capped per endpoint and refused with `413`
  before they are read: 4 MB for print and calibrate, 1 MB for a template,
  7 MB for an image upload (5 MB of image as base64), 64 kB elsewhere. At most
  two requests with a body over 1 MB are handled at a time; others wait a few
  seconds and then get `503` with `Retry-After`. JSON must be strict: `NaN`
  and `Infinity` are refused with `400`. Print and calibration requests are
  rate-limited per client address (`print_rate_limit`), so a stuck script
  cannot empty a roll.
- **Concurrent edits.** `GET` and `PUT /api/templates/{slug}` return an `ETag`.
  A save sent with `If-Match: <etag>` (or `If-None-Match: *` for "create
  only") is refused with `412` if someone else saved first. Saves without
  those headers overwrite, as before.

## Behind a reverse proxy

- Either pass the original `Host` header through to PeelPrint, or list the
  public origin in `trusted_origins`. Otherwise every change is refused with
  `403` and the code `csrf`.
- If the proxy passes the public `Host` through and every request gets `421`,
  that name is not known to PeelPrint: add it to `allowed_hosts` (hosts listed
  in `trusted_origins` are allowed already).
- Bind PeelPrint to loopback (`listen = "127.0.0.1:8080"`) when the proxy is on
  the same host, so the proxy cannot be bypassed.
- PeelPrint sees the proxy's address as the client. It does not read
  `X-Forwarded-For`. The print rate limit and the sign-in throttle therefore
  apply to all users of the proxy together.
