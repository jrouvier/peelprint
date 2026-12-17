# Fonts

PeelPrint draws every label in the browser, and then prints exactly what you
saw. A label must therefore use fonts that every browser opening PeelPrint can
load, not whatever happens to be installed on one computer. That is why
PeelPrint does not use your system fonts. It uses:

- the fonts that come with PeelPrint, and
- fonts you install on the PeelPrint server, in its **fonts folder**.

Fonts in the fonts folder are served by PeelPrint itself, so they appear in
the font menu of every browser that opens it. The MCP server uses them too.

## Fonts that come with PeelPrint

| Font | Good for |
|---|---|
| Inter | General text (the default) |
| Atkinson Hyperlegible | High legibility at small sizes |
| Roboto Condensed | Long text on narrow labels |
| Barlow Condensed | Narrow and very legible: more text per line |
| JetBrains Mono | Part numbers, IP and MAC addresses |
| IBM Plex Mono | Monospaced, for codes and serial numbers |
| IBM Plex Sans | Clean, technical labels |
| Liberation Sans | The same widths as Arial and Helvetica, for labels copied from other software |
| B612 | Designed for cockpit displays: legible at tiny sizes |
| B612 Mono | The monospaced B612 |
| Archivo Black | Bold headings |

Each comes in regular, italic, bold and bold italic, except Archivo Black,
which has a single heavy weight. All are under the SIL Open Font License; see
[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).

## Adding your own fonts

### 1. Get the font files

Download the font as TrueType (`.ttf`), OpenType (`.otf`), WOFF or WOFF2.
[Google Fonts](https://fonts.google.com) and
[Font Squirrel](https://www.fontsquirrel.com) have many free fonts. On Google
Fonts, "Get font" and then "Download all" gives you a zip; use the files in
its `static/` folder.

Use **static** fonts: one file per weight and style, such as
`Lato-Regular.ttf` and `Lato-Bold.ttf`. A *variable* font (one file for all
weights, with a name like `Lato[wght].ttf` or `Lato-Variable.ttf`) is not
supported.

Check the licence. A font under the SIL Open Font License or Apache License
is fine for labels, whether personal or business. A font you bought may limit
"web embedding" or the number of computers it is used on; PeelPrint serves
the file to every browser that opens it, which counts as web embedding.

### 2. Find the fonts folder

The fonts folder is `fonts/` in PeelPrint's data directory. PeelPrint creates
it, empty, when it starts.

| How PeelPrint runs | Fonts folder |
|---|---|
| systemd service (`contrib/peelprint.service`) | `/var/lib/peelprint/fonts` |
| Docker (`contrib/docker-compose.yml`) | `/data/fonts` inside the container (the `peelprint-data` volume) |
| `peelprint serve` as your own user | `~/.local/share/peelprint/fonts`, or `fonts/` in `$PEELPRINT_DATA` |

To keep fonts somewhere else, set `fonts_dir` in `config.toml` and restart
PeelPrint:

```toml
fonts_dir = "/srv/label-fonts"
```

### 3. Make one folder per font family

Inside the fonts folder, make a folder for each family. Give it the name you
want to see in the font menu, and put that family's files in it:

```
fonts/
├── Lato/
│   ├── Lato-Regular.ttf
│   ├── Lato-Italic.ttf
│   ├── Lato-Bold.ttf
│   ├── Lato-BoldItalic.ttf
│   └── OFL.txt
└── Open Sans/
    ├── OpenSans-Regular.ttf
    └── OpenSans-SemiBold.ttf
```

The folder name is the family name. It may contain letters, digits, spaces
and `. _ & + ( ) ' -`, up to 63 characters. If it is the same as one of the
fonts that come with PeelPrint, the font that comes with PeelPrint is used.

PeelPrint works out the weight and style of each file from the **end of its
name**, after the last `-` or `_`:

| File name ends in | Weight | Style |
|---|---|---|
| `-Regular`, `-Book`, `-Normal`, `-Roman` | 400 | upright |
| `-Italic` | 400 | italic |
| `-Bold` / `-BoldItalic` | 700 | upright / italic |
| `-Thin`, `-ExtraLight`, `-Light` | 100, 200, 300 | |
| `-Medium`, `-SemiBold`, `-ExtraBold`, `-Black` | 500, 600, 800, 900 | |

Any weight can have `Italic` (or `It` or `Oblique`) added, as in
`-LightItalic` or `-SemiBoldIt`. A file name with no `-` or `_` at all, like
`Lato.ttf`, is the regular face. Other files in the folder (licences,
readmes) are ignored.

The editor's weight menu offers the weights the family has, and Italic is
available when it has italic faces. Copy at least the regular face. If a
template asks for a weight or italic the family lacks, PeelPrint uses the
nearest face it has, and the editor shows a warning on that text.

### 4. Reload PeelPrint

You do not need to restart the server. Reload the page in the browser, and the
new family is in the font menu of a text object.

An MCP server notices new fonts within about 30 seconds. If you replace a
font file but keep its name, restart the MCP server.

## On a systemd install

The service runs as a throwaway user, so the fonts must be readable by
everyone. As root:

```sh
sudo mkdir -p /var/lib/peelprint/fonts/Lato
sudo cp Lato-*.ttf /var/lib/peelprint/fonts/Lato/
sudo chmod -R a+rX /var/lib/peelprint/fonts
```

`fonts_dir` cannot be under `/home`, `/root` or `/run/user`, because the
service unit hides those (`ProtectHome=yes`).

## With Docker

Copy the folder into the data volume, then fix the owner:

```sh
docker compose cp Lato peelprint:/data/fonts/Lato
docker compose exec -u 0 peelprint chown -R 10001:10001 /data/fonts/Lato
```

## Checking for problems

Open `/api/fonts` on your PeelPrint server, for example
`http://labels.example.lan/api/fonts`. It lists every family PeelPrint found,
with its faces, and a `problems` list that explains any file it skipped. The
browser console shows the same problems when the editor loads. Common ones:

- **"the weight and style cannot be told from the name"**: rename the file to
  end in `-Regular`, `-Bold` and so on.
- **"not a TTF font file"**: the file is not a font, or has the wrong
  extension. A download can be an HTML error page saved as `.ttf`.
- **"font files directly in the fonts folder are ignored"**: put them in a
  folder named after the family.
- **"the same weight and style as ..."**: two files map to the same face, for
  example `-Regular` and `-Book`. Remove one.

If the font menu shows a family as **"(not installed)"**, a template uses a
font this server does not have. It prints in Inter until you install that
font or pick another.

## Moving templates between servers

A template stores the font's family name, not the font file. If you copy a
template to another PeelPrint server, install the same fonts there, with the
same folder name, or the text prints in Inter.
