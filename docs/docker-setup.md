# Running the Client in Docker

For a print client on your own machine. (The server host's client updates
with the server: see [README → Updating](../README.md#updating).)

The client can run as a container instead of a bare `node client.js` process.
That suits a small always-on Linux box (Raspberry Pi, home server) next to the
printer, or any machine running Docker — Docker Desktop on Windows or macOS
included — when the printer is on the network.

## Quick start

```bash
git clone -b stable https://github.com/maxcheese3/ReceiptPrinterClub.git
cd ReceiptPrinterClub/client
cp .env.example .env
nano .env                     # SERVER_URL, API_KEY, TZ, and where the printer is (below)
cp docker-compose.example.yml docker-compose.yml
nano docker-compose.yml       # only for a USB printer: uncomment the devices block
docker compose up -d --build
```

`docker compose ps` shows the container as `healthy` once it's polling the
server. `docker compose logs -f` follows its log.

Your `docker-compose.yml` and `.env` are yours: git ignores them, so updates
never touch them. Keep the folder name, and don't add a `name:` line to the
compose file — the compose project, and with it the archive volume, is named
after the folder.

Without Compose, the same thing for a USB printer:

```bash
docker build -t printbridge-client .
docker run -d --name printbridge \
  --env-file .env \
  --device /dev/usb/lp0:/dev/usb/lp0 \
  --group-add "$(getent group lp | cut -d: -f3)" \
  -v printbridge-archive:/app/archive \
  --init --restart unless-stopped \
  printbridge-client
```

## Three ways to reach the printer from a container

**A. Raw USB device** — pass the device file into the container
with `--device`, and make sure the container's user can write to it. Device
permissions are enforced by the host's group ownership, which doesn't
automatically map into the container, so you also need `--group-add` with the
GID of the group that owns the device (`getent group lp` on most distros —
confirm with `ls -l /dev/usb/lp0`). Set `PRINTER_DEVICE=/dev/usb/lp0`.

A Bluetooth printer bound with `rfcomm bind` works the same way: pass
`--device /dev/rfcomm0:/dev/rfcomm0`, set `PRINTER_DEVICE=/dev/rfcomm0`, and
use the `dialout` group's GID for `--group-add`.

**B. CUPS over the network** — if the printer is managed by CUPS on another
machine, you don't need any device passthrough at all. Set `PRINTER_NAME` and
`CUPS_SERVER=that-machine.local` in `.env`; the `lp` command built into the
image talks to the remote CUPS server over the network.

**C. Network printer** — an Ethernet or wifi printer that accepts raw jobs on
port 9100 (most receipt printers with a network card do). Set
`PRINTER_HOST=` its IP address in `.env`; nothing else is needed, on any OS.
Jobs go straight to the printer, with no print queue in between. Give the
printer a DHCP reservation on your router so its address doesn't change.

With a network printer, a printer that's switched off doesn't lose messages:
the client hands them back to the server and tries again (every 10 s at first,
then every minute), and they print once it's back on.

## Characters per line and the test page

Characters per line and emoji style aren't in `.env` — set them on the website's **My
Printer** page, then click **Print test page** to check them. To print one
from the container directly:

```bash
docker compose exec printbridge-client node client.js --test-page
docker compose exec printbridge-client node client.js --test-page --cols 42   # try a width before saving it
```

(With the `docker run` example, use `docker exec printbridge …` instead.)

## Updating

Clients follow the `stable` branch, which moves to a new release once it has
run well on the main server:

```bash
cd ReceiptPrinterClub
git pull
cd client
docker compose up -d --build
```

On a stop, the client finishes the receipt it's printing and hands the rest
of its batch back to the server, so nothing is lost while it restarts.

## Upgrading a 3.x Docker client

Clients set up before 4.0, including ones on the `damon-linux-deployment`
branch, need a one-time switch:

1. Move to the `stable` branch:
   ```bash
   cd ReceiptPrinterClub
   git fetch origin
   git switch stable
   ```
2. In `client/.env`, delete `PRINT_COLUMNS`, `PRINT_FONT_SIZE`,
   `PRINT_WIDTH_MM`, `PRINT_DPI` and `PRINT_CUPS_MODE` (they're ignored now and
   only log a warning), and make sure `TZ` is set, e.g. `TZ=America/Chicago`.
3. Keep your existing `client/docker-compose.yml`, but remove any
   `WITH_CANVAS` build argument — it no longer exists. Don't rename the folder
   or add a `name:` line, or Compose starts a new project with an empty archive.
   (If you'd rather start from the new example, copy your `devices:` /
   `group_add:` lines into it.)
4. Rebuild and restart:
   ```bash
   cd client
   docker compose up -d --build
   ```
5. On the website's **My Printer** page, check **Characters per line** and
   click **Print test page**.

To go back, `git switch damon-linux-deployment` (or your old branch) and run
step 4 again.

## Running the raw JS instead of Docker

Docker is optional — everything works the same running directly with Node:

```bash
cd client/
npm install
cp .env.example .env
node client.js
```

See `docs/linux-setup.md` for OS-specific device/CUPS setup either way.

---

## Windows + Docker: do you need WSL2?

Short answer: **for a network printer, no — Docker Desktop works as it is
(scenario C). For a USB-connected printer, you'll run into the USB-passthrough
problem WSL2 has**, and running the client natively is much simpler.

**Docker Desktop itself.** Docker Desktop for Windows runs containers inside a
lightweight Linux VM. Since 2022 its default backend is WSL2, but Docker
Desktop manages that VM for you — you install Docker Desktop, and it works.
You don't need to separately install or configure a WSL2 distro just to run
`docker run`. Containers reach your local network as they are, so
`PRINTER_HOST` works without any extra setup.

**USB device passthrough is the actual complication.** A container on Windows
never sees Windows' USB stack directly — it only sees devices inside the Linux
VM. Windows doesn't pass arbitrary USB devices into that VM automatically. To
get `/dev/usb/lp0` (or similar) to show up so `--device` has something to
attach to, you'd need to:

1. Install [`usbipd-win`](https://github.com/dorssel/usbipd-win) on Windows.
2. `usbipd list` to find your printer, `usbipd bind` and `usbipd attach` to
   share it into a WSL2 distro.
3. From inside that WSL2 distro, confirm the device node appears
   (`ls /dev/usb/lp0` or similar).
4. Point `docker run --device` at that path — this only works if Docker
   Desktop's WSL2 integration is enabled for that distro.

This is real friction that most people don't want for a receipt printer.

**For a USB printer on Windows:** don't run the client in Docker at all. Run
it natively — `npm install && node client.js`, or install it as a Windows
service with `node install-service.js` — which sends each receipt through the
Windows print spooler (`print-raw.ps1`) and talks to your printer exactly like
any other Windows application. No VM, no USB passthrough, no WSL2 involved.

Don't run a native client and a Docker client for the same printer at the
same time: both would print every message.

| Setup | WSL2 needed? |
|---|---|
| Native Windows client (`node client.js` or Windows service) | No |
| Docker Desktop, network printer (`PRINTER_HOST`) | No (Docker Desktop's own VM, invisible to you) |
| Docker Desktop, printer reached via network CUPS server | No (Docker Desktop's own VM, invisible to you) |
| Docker Desktop, printer connected by USB to the Windows machine | Yes, via `usbipd-win`, and it's fiddly |
| Docker running on Linux/macOS/Raspberry Pi, printer plugged into that machine | N/A — not Windows |
