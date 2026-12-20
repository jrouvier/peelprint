# HTTP API

The web app and the [MCP server](mcp.md) use this API, and scripts can too.
The checks a request has to pass are described in [Security](security.md).

Request and response bodies are JSON. Errors have the form
`{"error": "<message>", "code": "<code>"}` with a matching HTTP status.

| Method | Path | Purpose |
|---|---|---|
| GET | `/healthz` | Liveness: `{"status": "ok", "version": "..."}`. Never requires auth. |
| GET | `/api/printers` | Printers with state, settings and cached capabilities (media list with catalog names, sizes in mm and pixels, margins, resolutions, formats, and `driver_options`, the CUPS queue's own options read from its PPD), and `loaded_media`, the label size each last printed on. |
| POST | `/api/printers` | Add a printer: `{uri, name?, id?, tls_verify?}`. |
| DELETE | `/api/printers/{id}` | Remove a printer that was added through the API. |
| POST | `/api/printers/{id}/refresh` | Query the printer's attributes again. |
| GET, PUT | `/api/printers/{id}/settings` | Read or change `feed_rotation`, `format`, `default_media`, `options`, `media_mode`, `favorite_media`, `lead_in_page`. `PUT` takes any subset; `null` resets a key. |
| POST | `/api/printers/{id}/print` | Print one or more labels as one job. See below. |
| POST | `/api/printers/{id}/calibrate` | Print a server-rendered test label: `{pattern?: "arrow" \| "pixels", media?, dpi?, format?, copies?, confirm_media?}`. On a continuous roll the label is 40 mm long; a fixed size over 500 mm is refused (`422 media_too_long`). |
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

The print request. Labels of one size go in one request and print as one job
of several pages, which a label printer feeds without stopping in between:

```json
{
  "media": "custom_27.86x88.9mm_27.86x88.9mm",
  "width_px": 329,
  "height_px": 1050,
  "encoding": "1bit",
  "job_name": "Pantry jar",
  "template": "pantry-jar",
  "pages": [
    { "bitmap_b64": "...", "vars": { "item": "Flour" } },
    { "bitmap_b64": "...", "vars": { "item": "Sugar" }, "copies": 2 }
  ]
}
```

- `media` is a keyword from the printer's media list and is required.
- The bitmaps must already be in page orientation (rotated by `feed_rotation`)
  and at the printer's resolution, and all the same size. A bitmap whose size
  does not match the media is refused, with a hint if it looks unrotated.
- On a continuous roll (a media item with `continuous: true`) the bitmaps
  must be the roll's width and may be any length from the item's
  `min_height_mm` to its `height_mm`. Name the roll's keyword in `media`; the
  printer is told a custom size of the bitmap's length, returned as
  `media_sent`.
- `encoding` is `"1bit"` (rows packed most significant bit first and padded to
  whole bytes; a set bit is black) or `"gray8"`.
- A page's `copies` repeat it in the job. A job holds at most 500 labels,
  copies included, and a request at most 4 MB: send a longer batch as several
  jobs.
- One label can also be sent without `pages`: `bitmap_b64`, `copies`,
  `queue_id` and `vars` at the top level.
- Optional: `job_name`, `dpi` (for printers with more than one resolution),
  `format` (overrides the printer's setting for this job), and `template` and
  `vars` (per page, or `template` for all), which are only recorded in the
  history.
- Optional `queue_id` on a page: the label comes from the print queue. A page
  whose item is no longer queued is left out of the job (listed in
  `queue_skipped`); the request is refused (`404 queue_item_not_found`,
  nothing printed) only when no label is left. Each item is removed from the
  queue once the printer has accepted the job.
- **Changing the label roll.** PeelPrint remembers the label size each printer
  last printed on, as the roll that is loaded. A print on another size is
  refused with `409 media_change`, naming both sizes (`loaded_media`,
  `loaded_media_name`, `media`, `media_name`), and nothing is printed. Load
  the other roll, then send the request again with `confirm_media` set to its
  `media`. Calibration and test labels are checked the same way.
- The response includes the IPP `job_id`, the format that was used,
  `pages` (in the document) and `labels`, and `unsupported_attributes`, the job
  attributes the printer said it ignored.