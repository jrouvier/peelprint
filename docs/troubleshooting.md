# Troubleshooting

- **A printer shows as `offline`.** `GET /api/printers` gives the reason in
  `error`. Check that the URI is reachable from where PeelPrint runs and that
  CUPS shares the queue with other hosts
  (`cupsctl --share-printers --remote-any` on the CUPS host).
- **The printer answers `400 bad request`.** CUPS rejects requests whose host
  name it does not recognise. Use the CUPS host's IP address in the URI, or add
  the name you use as a `ServerAlias` in `cupsd.conf` on the CUPS host.
- **Every request gets `421`.** The host name you use to reach PeelPrint is
  not one it knows. Add it to `allowed_hosts`
  ([Configuration](configuration.md#top-level-keys)).
- **`403` with code `csrf`.** The browser's origin does not match the `Host`
  header PeelPrint received. See [Behind a reverse proxy](security.md#behind-a-reverse-proxy).
- **The label prints sideways or upside down.** Run the
  [calibration](printers.md#calibration).
- **`bitmap_size_mismatch`.** The bitmap was rendered for a different media
  size or resolution, or was not rotated into page orientation.
- **The label prints at the wrong size or scaled.** Print the pixel pattern in
  both formats ([Print format](printers.md#print-format-pdf-or-pwg-raster)),
  then try `media_mode = "media-col"`.
- **A font you added is missing from the menu.** See
  [Fonts](fonts.md).
