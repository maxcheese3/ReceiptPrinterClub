# Standalone Print Client (no Docker, no Node)

> **Status: experimental**, on the `feat/standalone-sea-client` branch.
> The Docker and plain-Node clients in [README](../README.md#4-set-up-the-print-client)
> still work exactly as before; this is the path being tested to replace
> them for members. A tray/settings GUI (Tauri) is planned on top of this
> binary later — the binary is headless by design until then.

## What it is

One self-contained executable per OS/architecture (the Node SEA build in
`client/scripts/build-sea.js`): the same polling/layout/ESC-POS code as
`node client.js`, printing byte-identical receipts (checked by
`client/scripts/parity-check.js` against golden hashes). No Node.js, git,
npm, or Docker needed on the machine with the printer.

Getting a binary:

- **From CI:** the *Client (standalone binary)* GitHub Action builds
  `windows-x64`, `linux-x64`, `linux-arm64` (Raspberry Pi) and
  `macos-arm64` artifacts, each smoke-tested, with a `SHA256SUMS.txt`.
- **From source:** in `client/`, `npm install && npm run build:sea`
  produces `dist/printbridge-client[.exe]` for the machine you run it on
  (a SEA wraps a node binary for that exact target).

Binaries are currently **unsigned**: expect a SmartScreen prompt on
Windows ("More info → Run anyway") and Gatekeeper on macOS
(right-click → Open, or `xattr -dr com.apple.quarantine <binary>`).

## Running it

Put the binary in a folder of its own, with a `.env` **next to it** —
copy `client/.env.example` there and fill in `SERVER_URL`, `API_KEY` and
where the printer is (`PRINTER_HOST` / `PRINTER_DEVICE` / `PRINTER_NAME`),
exactly as for the Node client. Migrating an existing install is just:
copy the binary next to your current `client/.env` (and `archive/`).

```text
my-printer/
  printbridge-client.exe      # or printbridge-client on macOS/Linux
  .env
```

```powershell
.\printbridge-client.exe                 # Windows, foreground
.\printbridge-client.exe --test-page --cols 42
.\printbridge-client.exe --version
```

`--config <path>` (or env `PRINTBRIDGE_CLIENT_CONFIG`) points at a `.env`
somewhere else; without it, a `.env` in the current folder is also picked
up. The message archive defaults to `archive/` next to the binary.

**Don't run two clients for the same printer at once** (binary + Docker,
or binary + `node client.js`): both would poll the same queue.

## Run at boot (service)

```powershell
# Windows — in an Administrator terminal:
.\printbridge-client.exe install-service
.\printbridge-client.exe remove-service
```

Windows registers a real service (`PrintBridgeClient`) running the binary
with `--service`; it logs to `logs\client.log` next to the binary and
restarts with back-off if it dies. Edit `.env`, then restart it with
`Restart-Service PrintBridgeClient`.

On macOS, `install-service` writes a LaunchAgent (login service, logs in
`~/Library/Logs/PrintBridge/`). On Linux it writes a systemd unit next to
the binary and prints the `sudo cp … && systemctl enable` commands.

## Building / verifying changes

```bash
cd client
npm install
npm run parity-check                                  # plain node vs golden hashes
npm run build:sea                                     # -> dist/printbridge-client[.exe]
node scripts/parity-check.js --sea dist/printbridge-client.exe --expect scripts/parity-baseline.json
```

If a change to `layout.js`/`escpos.js` intentionally changes the printed
bytes, regenerate the baseline (`node scripts/parity-check.js > scripts/parity-baseline.json`)
and say so in the changelog entry.
