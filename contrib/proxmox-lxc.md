# Proxmox LXC with a USB label printer

This recipe puts CUPS and PeelPrint in one unprivileged Debian 13 container on
a Proxmox VE host, with a USB label printer plugged into the host. It is the
deployment PeelPrint is developed against, using a DYMO LabelWriter 450 Turbo.

The key facts come from that deployment and are recorded in `DESIGN.md`
(section 11): the packages, the `dev0` line, the `parallel:` queue URI and the
`cupsctl` command. The commands around them were written out for this document.
Steps or details that were **not** taken from the reference deployment are
marked *(inferred)*. Check those against your own system, and please report
corrections.

Placeholders used below: container ID `120`, queue name `DYMO_LW450T`, and
`labels.example.lan` for the container's host name.

## How it works

A USB printer shows up on a Linux host in two ways:

- as a libusb device, `/dev/bus/usb/BBB/DDD`. This is what CUPS's own `usb`
  backend uses.
- as a kernel printer device, `/dev/usb/lp0`, provided by the `usblp` module.

Pass the second one into the container, not the first:

- `/dev/usb/lp0` has a fixed device number (character device 180:0), so the
  passthrough keeps working when the printer is unplugged and plugged back in.
  The `/dev/bus/usb/BBB/DDD` path changes every time.
- The libusb route needs to detach the kernel driver from the device, and that
  fails in an unprivileged container.

CUPS in the container then prints to the device with its `parallel` backend,
which on Debian will open any device path it is given.

## 1. On the Proxmox host: check the device

Plug the printer in and check that the kernel device exists:

```sh
ls -l /dev/usb/lp0
```

It should be a character device with numbers `180, 0`.

*(inferred)* If it is missing, the `usblp` module is probably not loaded. Load
it, and have it loaded at boot:

```sh
modprobe usblp
echo usblp > /etc/modules-load.d/usblp.conf
```

*(inferred)* Do not install CUPS on the Proxmox host itself. A CUPS `usb`
backend on the host would claim the printer and detach `usblp` from it.

## 2. Create the container

Create an **unprivileged Debian 13** container in the usual way (web UI or
`pct create`). PeelPrint needs little: its design target is a container with
256 to 512 MB of memory. Give the container a fixed address or a DNS name,
since browsers and other machines will connect to it.

## 3. Pass the printer device into the container

Add this line to `/etc/pve/lxc/120.conf` on the host:

```
dev0: /dev/usb/lp0,gid=7,mode=0660
```

Group 7 is `lp` in Debian, the group CUPS runs its `parallel` backend under, so
the backend can open the device and nothing else in the container can.

*(inferred)* The same thing from the command line, on Proxmox VE versions that
support device passthrough entries for containers:

```sh
pct set 120 --dev0 /dev/usb/lp0,gid=7,mode=0660
```

Restart the container, then check inside it:

```sh
ls -l /dev/usb/lp0      # expect: crw-rw---- 1 root lp 180, 0 ...
```

## 4. In the container: CUPS and the driver

```sh
apt update
apt install cups printer-driver-dymo avahi-daemon
```

`printer-driver-dymo` is the driver for DYMO LabelWriters. For another make of
printer, install its driver package instead; everything else stays the same.

Find the driver's name for your model and create the queue with the
`parallel:` URI:

```sh
lpinfo -m | grep -i dymo
lpadmin -p DYMO_LW450T -E -v parallel:/dev/usb/lp0 -m <name from lpinfo>
```

*(inferred: the exact `lpinfo` and `lpadmin` invocations. The reference queue
uses the `lw450t.ppd` driver from `printer-driver-dymo` and the device URI
`parallel:/dev/usb/lp0`.)*

Share the queue on the network:

```sh
cupsctl --share-printers --remote-any
```

CUPS now advertises the queue over Bonjour/AirPrint as well, through
`avahi-daemon`, so macOS and iOS devices can print to it directly without
PeelPrint. That is a side benefit; PeelPrint does not depend on it.

Check the result:

```sh
lpstat -v      # device for DYMO_LW450T: parallel:/dev/usb/lp0
lpstat -p      # printer DYMO_LW450T is idle
```

## 5. In the container: PeelPrint

PeelPrint is not on PyPI yet, so install it from a checkout. Debian 13 ships
Python 3.13, which is new enough.

```sh
apt install python3-venv git
git clone <repository URL> /opt/peelprint-src
python3 -m venv /opt/peelprint
/opt/peelprint/bin/pip install /opt/peelprint-src
```

Write the configuration. `discover` prints a ready-made `[[printer]]` block for
each CUPS queue. Run it once to see that it finds the queue, then save its
output:

```sh
/opt/peelprint/bin/peelprint discover
install -d /etc/peelprint
/opt/peelprint/bin/peelprint discover > /etc/peelprint/config.toml
```

The file should look like this:

```toml
# DYMO LabelWriter 450 Turbo (DYMO LabelWriter 450 Turbo), idle
[[printer]]
id = "dymo-lw450t"
name = "DYMO LabelWriter 450 Turbo"
uri = "ipp://localhost:631/printers/DYMO_LW450T"
```

See `contrib/config.example.toml` for the other settings.

Install and start the service:

```sh
install -m 0644 /opt/peelprint-src/contrib/peelprint.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now peelprint
systemctl status peelprint
curl http://localhost:8080/healthz
```

The unit as shipped has been started successfully on Debian 13's systemd in a
test container. It has not been tried inside an unprivileged LXC specifically.
*(inferred)* systemd's sandboxing generally needs the container's `nesting`
feature (`features: nesting=1` in the container's config), which Proxmox turns
on by default for unprivileged containers created in the web UI. If the
service still fails to start because of a sandboxing option, the journal
(`journalctl -u peelprint`) names it; remove that line from the unit and
please report it.

## 6. Calibrate and print

From any machine on the LAN, with `dymo-lw450t` being the `id` from the config:

```sh
curl -X POST -H 'Content-Type: application/json' -d '{}' \
  http://labels.example.lan:8080/api/printers/dymo-lw450t/calibrate
```

A label with a large arrow should come out.
[Printer setup](../docs/printers.md) explains how to turn the arrow's
direction into the `feed_rotation` setting, and its "Print format" section
explains the pixel-pattern print that tells you whether to use PDF or PWG
raster.

## Notes

- **Security.** PeelPrint has no login by default, and
  `cupsctl --remote-any` lets any host that can reach the container print
  through CUPS too. Keep the container on a trusted LAN. See
  [Security](../docs/security.md) before exposing it any further.
- **Unplugging.** After the printer is unplugged and plugged back in, the
  device is `/dev/usb/lp0` with the same numbers again, and printing resumes
  without touching the container. *(inferred)* If a second USB printer is
  attached to the host, the two may swap between `lp0` and `lp1` across
  reboots.
- **Backups.** PeelPrint's state is `/var/lib/peelprint` in the container
  (templates, images, settings, history). The CUPS queue is in `/etc/cups`.
