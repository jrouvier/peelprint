# HTTP API

The web app and the [MCP server](mcp.md) use this API, and scripts can too.
The checks a request has to pass are described in [Security](security.md).

Request and response bodies are JSON. Errors have the form
`{"error": "<message>", "code": "<code>"}` with a matching HTTP status.

| Method | Path | Purpose |
|---|---|---|
| GET | `/healthz` | Liveness: `{"status": "ok", "version": "..."}`. Never requires auth. |
| GET | `/api/printers` | Printers with state, settings and cached capabilities (media list with catalog names, sizes in mm and pixels, margins, resolutions, formats). |
| POST | `/api/printers` | Add a printer: `{uri, name?, id?, tls_verify?}`. |
| DELETE | `/api/printers/{id}` | Remove a printer that was added through the API. |
| POST | `/api/printers/{id}/refresh` | Query the printer's attributes again. |
| GET, PUT | `/api/printers/{id}/settings` | Read or change `feed_rotation`, `format`, `default_media`, `options`, `media_mode`, `favorite_media`. `PUT` takes any subset; `null` resets a key. |
| POST | `/api/printers/{id}/print` | Print a bitmap. See below. |
| POST | `/api/printers/{id}/calibrate` | Print a server-rendered test label: `{pattern?: "arrow" \| "pixels", media?, dpi?, format?, copies?}`. |
| GET | `/api/printers/{id}/jobs` | Active and recent jobs. `?which=active` for active only, `?limit=N`. |
| DELETE | `/api/printers/{id}/jobs/{job}` | Cancel a job. |
| GET | `/api/templates` | List of `{slug, name, media, updated}`. |
| GET, PUT, DELETE | `/api/templates/{slug}` | Read, save (validated, 1 MB at most) or delete a template. |
| POST | `/api/assets` | Upload an image, as `{"data_b64": "..."}` or as the raw bytes with an image content type. Returns `{hash, ext, mime, size}`. |
| GET | `/api/assets/{hash}` | Download an image. |
| GET | `/api/stock` | The label stock catalog. |
| GET | `/api/fonts` | Fonts added on this server ([Fonts](fonts.md)): `{families, problems}`. |
| GET | `/api/fonts/{id}.{ext}` | One of those font files. |
| GET | `/api/history` | Recent prints, newest first. `?limit=N`, `?printer=ID`. |
| GET | `/api/queue` | The shared print queue, oldest first: `{items, count, max_items}`, with an `ETag` (send `If-None-Match` to poll cheaply). |
| POST | `/api/queue` | Add labels: `{items: [{template, slug?, name?, vars?, copies?, n?, source?}]}`. Returns the created items. |
| PUT | `/api/queue/{id}` | Replace one queued label, keeping its place: `{item: {...}}`. The new item gets a new id. |
| DELETE | `/api/queue/{id}` | Remove one queued label. |
| DELETE | `/api/queue` | Clear the queue. |

The print request:

```json
{
  "media": "custom_27.86x88.9mm_27.86x88.9mm",
  "width_px": 329,
  "height_px": 1050,
  "encoding": "1bit",
  "bitmap_b64": "...",
  "copies": 1,
  "job_name": "Pantry jar",
  "template": "pantry-jar",
  "vars": { "item": "Flour" }
}
```

- `media` is a keyword from the printer's media list and is required.
- The bitmap must already be in page orientation (rotated by `feed_rotation`)
  and at the printer's resolution. A bitmap whose size does not match the media
  is refused, with a hint if it looks unrotated.
- `encoding` is `"1bit"` (rows packed most significant bit first and padded to
  whole bytes; a set bit is black) or `"gray8"`.
- Optional: `copies`, `job_name`, `dpi` (for printers with more than one
  resolution), `format` (overrides the printer's setting for this job), and
  `template` and `vars`, which are only recorded in the history.
- Optional `queue_id`: the label comes from the print queue. It is refused
  (`404 queue_item_not_found`, nothing printed) when that item is no longer
  queued, and removed from the queue once the printer has accepted the job.
- The response includes the IPP `job_id`, the format that was used and
  `unsupported_attributes`, the job attributes the printer said it ignored.
