# Installing PeelPrint

You need Python 3.11 or newer and a printer reachable over IPP, which usually
means a CUPS queue. The examples use `cups-host` for the machine that runs
CUPS; use `localhost` if that is the same machine.

## Where the printer can be plugged in

PeelPrint sends labels over IPP. It needs something that answers IPP for the
printer: a CUPS queue, or the printer itself. The people who design and print
labels only need a browser, on any system, so this is about the one machine
the printer is attached to.

| The printer is attached to | Does it work? |
|---|---|
| Linux (a home server, a container, a Raspberry Pi) | Yes. This is what PeelPrint is built for and tested on. |
| A Mac | Yes. macOS prints through CUPS, so every printer you add is already a CUPS queue. Checked with a DYMO LabelWriter 450 Turbo on USB: discovery, label sizes, the calibration label, and the pixel pattern as PDF. |
| Windows | Not directly. CUPS does not run on Windows. See below. |
| The network, and it speaks IPP itself | It should, with no CUPS at all. Not tested yet. |

### Linux

Install CUPS and the printer's driver, add the printer to CUPS, then follow
one of the recipes below.

### Mac

Add the printer in System Settings, with the manufacturer's driver, and print
a test page from any app. Make sure the printer's own driver is chosen under
**Use**: a queue added as "Generic PostScript Printer" offers paper sizes such
as Letter and A4 and no label sizes. The printer is then a CUPS queue on that Mac.
`lpstat -p` lists the queue names, and the queue is at
`ipp://localhost:631/printers/<queue-name>`. Install PeelPrint on the Mac with
recipe 1, and `peelprint discover` will find it.

Leave the print format on `auto`, which sends PDF: PWG raster jobs
[fail on a Mac](printers.md#print-format-pdf-or-pwg-raster).

CUPS on a Mac answers only the Mac itself. To run PeelPrint on another
machine, turn on Printer Sharing for that printer in System Settings first,
and use the Mac's name in place of `cups-host`.

### Windows

Windows does not print through CUPS, and PeelPrint cannot send jobs to the
Windows print system. Use one of these instead:

- **Move the printer to a small Linux machine.** A Raspberry Pi with the
  printer plugged in runs CUPS and PeelPrint, and everyone opens the page from
  their Windows browser. See recipe 4.
- **Use a printer that speaks IPP itself**, as described next.

CUPS inside WSL can be made to work by passing the USB printer through to it,
but it is fiddly and not a setup this project tests or supports.

### A printer that speaks IPP itself

A network printer sold as driverless, AirPrint or IPP Everywhere answers IPP
directly, and PeelPrint can print to it without CUPS. Give its address as the
printer's `uri` ([Configuration](configuration.md)) and choose PWG raster as
the [print format](printers.md#print-format-pdf-or-pwg-raster). Most USB label
printers do not do this and need a CUPS queue in front of them.
Check it with the calibration label and the pixel pattern
([Printer setup](printers.md#calibration)).

## 1. pipx, on the same host as CUPS

PeelPrint is not published to PyPI yet, so install it from a checkout or a git
URL:

```sh
# from a checkout
git clone <repository URL> peelprint
pipx install ./peelprint

# or straight from git
pipx install "git+<repository URL>"
```

Once it is published this will be `pipx install peelprint`.

Then find your printer and write a config file:

```sh
peelprint discover                 # asks CUPS on localhost:631
peelprint discover cups-host       # or another CUPS server
```

`discover` prints one `[[printer]]` block per queue, ready to paste. Put it in
`~/.local/share/peelprint/config.toml` (see [Configuration](configuration.md) for
the other places PeelPrint looks):

```toml
[[printer]]
id = "dymo"
name = "DYMO LabelWriter 450 Turbo"
uri = "ipp://localhost:631/printers/DYMO_LW450T"
```

Start the server:

```sh
peelprint serve
```

It listens on `0.0.0.0:8080` by default. Check it with
`curl http://localhost:8080/healthz`, then
[calibrate the feed direction](printers.md#calibration).

To run it as a service, see `contrib/peelprint.service`.

## 2. Docker

The container needs neither CUPS nor USB access. It reaches the printer over
IPP on another host.

```sh
docker build -f contrib/Dockerfile -t peelprint .
docker run -d --name peelprint -p 8080:8080 \
  -v peelprint-data:/data \
  -v "$PWD/config.toml:/etc/peelprint/config.toml:ro" \
  peelprint
```

The image runs as a non-root user (uid 10001) and keeps its state in the
`/data` volume. The config file must exist before you start the container and
must be readable by that user (mode 0644). In it, point `uri` at the CUPS host
by name or address. `localhost` inside the container is the container itself.

If you bind-mount a host directory on `/data` instead of using a named volume,
make it writable by uid 10001.

`contrib/docker-compose.yml` does the same with Compose, and includes an
optional, untested example of a CUPS container.

## 3. Proxmox LXC with a USB label printer

This is the reference deployment: an unprivileged Debian 13 container that runs
CUPS and PeelPrint, with the printer's kernel `usblp` device passed in from the
Proxmox host. The full recipe is in
[`contrib/proxmox-lxc.md`](../contrib/proxmox-lxc.md).

## 4. Raspberry Pi

Follow recipe 1. Raspberry Pi OS based on Debian 12 or newer has a new enough
Python (3.11+). Install CUPS and the printer's driver first, add the printer to
CUPS in the usual way, then run `peelprint discover`.

A note on `usblp`: the `/dev/usb/lp0` passthrough described in the Proxmox
recipe exists to get a USB printer into an unprivileged container. On a Pi
that runs CUPS directly on the host you should not need it. (This paragraph is
an inference from the design, and PeelPrint has not been tested on a Pi.)
