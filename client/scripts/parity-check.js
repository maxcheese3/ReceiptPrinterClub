/**
 * parity-check.js — proves a built client prints byte-identical ESC/POS to
 * the plain `node client.js` client. Dev/CI tool, not shipped to printers.
 *
 *   node scripts/parity-check.js                 # unbundled client, prints hashes as JSON
 *   node scripts/parity-check.js --sea <binary>  # SEA binary
 *   node scripts/parity-check.js --sea <binary> --expect hashes.json
 *
 * Runs two jobs against a local TCP sink (PRINTER_HOST) and a fake server:
 * the 48-column test page, then one message with emoji, accents, markup and
 * an image on a separate receipt. Prints {testPage, message} sha256 hashes.
 *
 * Server-side client version is ignored; the bytes are what matters, so the
 * comparison is against the same code path the printers already validated.
 */

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const CLIENT_DIR = path.join(__dirname, "..");
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = { sea: null, expect: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--sea") out.sea = argv[++i];
    else if (argv[i] === "--expect") out.expect = argv[++i];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return out;
}

// ── TCP sink: stands in for a network printer on port 9100 ──────────────────
function startSink() {
  const sink = { chunks: [], waiters: [], server: null, port: 0 };
  sink.reset = () => { sink.chunks = []; };
  sink.bytes = () => Buffer.concat(sink.chunks);
  sink.waitForClose = () =>
    new Promise((resolve) => {
      const started = Date.now();
      (function poll() {
        if (sink.chunks.length && Date.now() - started > 300) return resolve(sink.bytes());
        if (Date.now() - started > 20_000) return resolve(sink.bytes());
        setTimeout(poll, 50);
      })();
    });
  sink.server = net.createServer((sock) => {
    sock.on("data", (d) => sink.chunks.push(d));
    sock.on("end", () => sock.end()); // hang up once the client is done sending
    sock.on("error", () => {});
  });
  return new Promise((resolve) => {
    sink.server.listen(0, "127.0.0.1", () => {
      sink.port = sink.server.address().port;
      resolve(sink);
    });
  });
}

// ── Fake PrintBridge server ──────────────────────────────────────────────────
async function makePng() {
  const Jimp = require("jimp");
  const img = new Jimp(24, 18, 0xffffffff);
  for (let y = 0; y < 18; y++)
    for (let x = 0; x < 24; x++)
      img.setPixelColor(Jimp.rgbaToInt(x * 10, y * 12, (x + y) * 7 % 256, 255), x, y);
  return img.getBufferAsync(Jimp.MIME_PNG);
}

const MESSAGE = {
  id: "11111111-2222-3333-4444-555555555555",
  printer_id: "11111111-2222-3333-4444-555555555555",
  sender_name: "Parity Check",
  sender_email: "parity@example.com",
  source: "web",
  created_at: "2026-01-02T03:04:05",
  status: "pending",
  body:
    "# Parity Heading\n" +
    "## Banner é ñ ü\n" +
    "**bold** __underlined__ plain café £½° --- not a rule (inline)\n" +
    "---\n" +
    "A reasonably long line that should wrap nicely onto the next line of the receipt paper here.\n" +
    "Emoji: 😀 ❤️ 👍 “smart quotes” — dash…\n" +
    "    indented ascii <3 :D",
  font_size: 12,
  align: "left",
  word_wrap: 1,
  image_path: "parity.png",
};

function startFakeServer(png) {
  const state = { delivered: false, patches: [] };
  const server = http.createServer((req, res) => {
    const url = req.url;
    const send = (code, body, type = "application/json") => {
      res.writeHead(code, { "Content-Type": type });
      res.end(Buffer.isBuffer(body) ? body : typeof body === "string" ? body : JSON.stringify(body));
    };
    if (req.method === "GET" && url === "/api/messages/poll") {
      if (state.delivered) return send(200, { messages: [] });
      state.delivered = true;
      return send(200, {
        print_width_dots: 576, emoji_mode: "glyph", image_cut: "separate", paused: false,
        messages: [MESSAGE],
      });
    }
    if (req.method === "GET" && url === "/uploads/parity.png") return send(200, png, "image/png");
    if (req.method === "PATCH" && url.startsWith("/api/messages/")) {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        state.patches.push(JSON.parse(body || "{}"));
        send(200, { ok: true });
      });
      return;
    }
    send(404, { error: "not found" });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port }));
  });
}

// ── Child client ─────────────────────────────────────────────────────────────
function clientCommand(seaPath) {
  return seaPath
    ? { file: path.resolve(seaPath), args: [] }
    : { file: process.execPath, args: [path.join(CLIENT_DIR, "client.js")] };
}

function baseEnv(sinkPort, tempDir, serverUrl) {
  const env = { ...process.env };
  for (const k of ["PRINTER_DEVICE", "PRINTER_NAME", "PRINT_MODE", "PRINT_CUPS_MEDIA"]) delete env[k];
  Object.assign(env, {
    SERVER_URL: serverUrl,
    API_KEY: "parity-check-key",
    PRINTER_HOST: "127.0.0.1",
    PRINTER_PORT: String(sinkPort),
    TEMP_DIR: tempDir,
    ARCHIVE_ENABLED: "false",
    TZ: "America/Chicago",
    POLL_INTERVAL_MS: "500",
  });
  return env;
}

function runChild(cmd, args, env, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd.file, [...cmd.args, ...args], { env, cwd: CLIENT_DIR });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout after ${timeoutMs}ms:\n${out}`)); }, timeoutMs);
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, out }); });
    return child;
  });
}

async function main() {
  const { sea, expect } = parseArgs(process.argv.slice(2));
  const cmd = clientCommand(sea);
  const sink = await startSink();
  const png = await makePng();
  const fake = await startFakeServer(png);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "printbridge-parity-"));

  try {
    // 1) Test page at 48 columns (no server round-trip needed with --cols).
    sink.reset();
    const tp = await runChild(cmd, ["--test-page", "--cols", "48"],
      baseEnv(sink.port, tempDir, "http://127.0.0.1:9"), 30_000);
    if (tp.code !== 0) throw new Error(`test page exited ${tp.code}:\n${tp.out}`);
    const testBytes = await sink.waitForClose();

    // 2) One full message through the fake server.
    sink.reset();
    const env = baseEnv(sink.port, tempDir, `http://127.0.0.1:${fake.port}`);
    const child = spawn(cmd.file, cmd.args, { env, cwd: CLIENT_DIR });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const deadline = Date.now() + 40_000;
    while (!fake.state.patches.some((p) => p.status === "printed")) {
      if (Date.now() > deadline) { child.kill(); throw new Error(`message never reported printed:\n${out}`); }
      await sleep(100);
    }
    const msgBytes = await sink.waitForClose();
    child.kill();
    await sleep(300);

    const result = {
      client: sea ? path.basename(sea) : "node client.js",
      testPage: { bytes: testBytes.length, sha256: sha256(testBytes) },
      message: { bytes: msgBytes.length, sha256: sha256(msgBytes), patches: fake.state.patches },
    };
    console.log(JSON.stringify(result, null, 2));

    if (expect) {
      const want = JSON.parse(fs.readFileSync(expect, "utf8"));
      const mismatches = [];
      for (const k of ["testPage", "message"])
        if (result[k].sha256 !== want[k].sha256)
          mismatches.push(`${k}: got ${result[k].sha256} (${result[k].bytes}b), want ${want[k].sha256} (${want[k].bytes}b)`);
      if (mismatches.length) {
        console.error("PARITY MISMATCH:\n" + mismatches.join("\n"));
        process.exit(1);
      }
      console.log("PARITY OK");
    }
  } finally {
    sink.server.close();
    fake.server.close();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => { console.error(err.message || err); process.exit(1); });
