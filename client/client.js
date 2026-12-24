const path   = require("path");
const fs     = require("fs");
const os     = require("os");
const util   = require("util");
const runtime = require("./runtime");
const { version: CLIENT_VERSION } = require("./package.json");

// ── Early CLI: --version and service install/remove need no config ───────────
const argv = process.argv.slice(2);
function argValue(name) {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : "";
}
const CONFIG_ARG   = argValue("config");
const SERVICE_MODE = argv.includes("--service");

if (argv.includes("--version") || argv.includes("-v")) {
  console.log(`PrintBridge Client ${CLIENT_VERSION}`);
  process.exit(0);
}
const serviceAction = argv.includes("install-service") || argv.includes("--install-service") ? "install"
  : argv.includes("--remove-service") || argv.includes("remove-service") ? "remove" : null;
if (serviceAction) {
  process.exit(require("./install-service").run(serviceAction, { configArg: CONFIG_ARG }));
}

// .env next to the executable (or this folder under plain node) is the client's
// only config — including when run as a service, whose working directory may
// be somewhere else. --config / PRINTBRIDGE_CLIENT_CONFIG override the path.
const CONFIG_PATH = runtime.resolveConfigPath(CONFIG_ARG);
if ((CONFIG_ARG || process.env.PRINTBRIDGE_CLIENT_CONFIG) && !fs.existsSync(CONFIG_PATH)) {
  console.error(`[FATAL] Config file not found: ${CONFIG_PATH}`);
  process.exit(1);
}
require("dotenv").config({ path: CONFIG_PATH });

const axios = require("axios");

const layout = require("./layout");
const escpos = require("./escpos");
const output = require("./output");

// ── Config ────────────────────────────────────────────────────────────────────
const SERVER_URL      = (process.env.SERVER_URL || "http://localhost:3000").replace(/\/$/, "");
const API_KEY         = process.env.API_KEY;
const POLL_MS         = parseInt(process.env.POLL_INTERVAL_MS  || "5000", 10);
const TEMP_DIR        = process.env.TEMP_DIR || path.join(os.tmpdir(), "printbridge");
const LOG_LEVEL       = process.env.LOG_LEVEL || "info";
const ARCHIVE_ENABLED = process.env.ARCHIVE_ENABLED !== "false";
const ARCHIVE_DIR     = process.env.ARCHIVE_DIR || path.join(runtime.BASE_DIR, "archive");
const BRIGHTNESS      = parseInt(process.env.PRINT_BRIGHTNESS || "40", 10);
const CHUNK_ROWS      = parseInt(process.env.PRINT_RASTER_CHUNK_ROWS || "256", 10);

// Settings that no longer do anything, and what replaced them.
// LEGACY(old-client): helps people upgrading from a pre-4.0 .env — remove once
// every printer reports a new client.
const RETIRED_VARS = {
  PRINT_COLUMNS:   "characters per line is set on the My Printer page",
  PRINT_WIDTH_MM:  "characters per line is set on the My Printer page",
  PRINT_DPI:       "characters per line is set on the My Printer page",
  PRINT_FONT_SIZE: "each sender picks a size",
  PRINT_CUPS_MODE: "use PRINT_MODE=driver for printers that ignore ESC/POS",
};

if (!API_KEY) { console.error(`[FATAL] API_KEY not set in ${CONFIG_PATH}`); process.exit(1); }
fs.mkdirSync(TEMP_DIR, { recursive: true });

// ── Logger ────────────────────────────────────────────────────────────────────
// Console always; under --service also appended to logs/client.log next to
// the executable (a Windows service has no console to print to). One
// rotated backup, capped by renaming at ~5 MB.
const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const lvl = LEVELS[LOG_LEVEL] !== undefined ? LEVELS[LOG_LEVEL] : 1;
const LOG_FILE = SERVICE_MODE ? path.join(runtime.BASE_DIR, "logs", "client.log") : null;
if (LOG_FILE) { try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); } catch {} }
function appendLog(line) {
  if (!LOG_FILE) return;
  try {
    if (fs.statSync(LOG_FILE).size > 5_000_000) fs.renameSync(LOG_FILE, LOG_FILE + ".1");
  } catch {}
  try { fs.appendFileSync(LOG_FILE, line + "\n"); } catch {}
}
function makeLogger(label, fn, level) {
  return (...a) => {
    if (lvl > level) return;
    const line = `${ts()} ${label} ${util.format(...a)}`;
    fn(line);
    appendLog(line);
  };
}
const log = {
  debug: makeLogger("[DEBUG]", console.debug, 0),
  info:  makeLogger("[INFO] ", console.info, 1),
  warn:  makeLogger("[WARN] ", console.warn, 2),
  error: makeLogger("[ERROR]", console.error, 3),
};
function ts() { return new Date().toISOString().replace("T", " ").slice(0, 19); }

// ── Printer settings ──────────────────────────────────────────────────────────
// Printer width, emoji mode and image cut are set on the My Printer page and
// arrive with every poll, so changes apply without restarting the client.
const printer = { widthDots: layout.DEFAULT_WIDTH_DOTS, emojiMode: "glyph", imageCut: "same" };
let warnedOldServer = false;
let lastSettings = "";
// Printing paused on the My Printer page: the server sends no messages until
// it's switched back on. Tracked only to log the change once.
let paused = false;

function applySettings(data) {
  // LEGACY(old-client): only reachable while a server from before 4.0 is still
  // running — remove once every printer reports a new client (keep the default).
  if (!data.print_width_dots) {
    if (!warnedOldServer) {
      log.warn(`Server didn't send a printer width (older server?) — using ${printer.widthDots} dots (32 characters per line).`);
      warnedOldServer = true;
    }
    return;
  }
  printer.widthDots = data.print_width_dots;
  printer.emojiMode = data.emoji_mode === "text" ? "text" : "glyph";
  printer.imageCut  = data.image_cut === "separate" ? "separate" : "same";
  const cols = layout.colsFor(printer.widthDots, layout.SIZES[1]);
  const summary = `${cols} characters per line (${printer.widthDots} dots), ` +
    `emoji: ${printer.emojiMode === "text" ? "text" : "pictures"}, ` +
    `images: ${printer.imageCut === "separate" ? "separate receipt" : "same receipt"}`;
  if (summary !== lastSettings) log.info(`[settings] ${summary}`);
  lastSettings = summary;
}

// ── HTTP ──────────────────────────────────────────────────────────────────────
const http = axios.create({
  baseURL: SERVER_URL,
  // The server shows the client version with the printer's info, so everyone
  // can see which printers still run an old client.
  headers: { "X-API-Key": API_KEY, "X-Client-Version": CLIENT_VERSION },
  timeout: 10_000,
});

async function pollMessages() {
  const { data } = await http.get("/api/messages/poll");
  applySettings(data);
  if (!!data.paused !== paused) {
    paused = !!data.paused;
    log.info(paused
      ? "[paused] Printing is paused on the My Printer page. Messages wait on the server until it's switched back on."
      : "[paused] Printing resumed.");
  }
  return data.messages || [];
}
// ── Status reports ────────────────────────────────────────────────────────────
// A report that can't reach the server (it's restarting for an update, or the
// network dropped) is retried briefly, then parked here and sent before the
// next poll. A message that printed is only ever reported "printed": the old
// client reported "failed" when the "printed" report failed, and the server
// kept showing it as printing forever.
const pendingReports = new Map(); // message id → { status, error }
const REPORT_RETRY_MS = [500, 1000, 2000, 4000];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpError(err) {
  return err.response ? `server ${err.response.status}` : err.code || err.message;
}
// Worth retrying: no answer at all, a server error, or rate limiting.
function isTransient(err) {
  if (!err.response) return true;
  const s = err.response.status;
  return s >= 500 || s === 429;
}

async function report(id, status, error = null) {
  // Server already unreachable this round — queue behind the others.
  if (pendingReports.size > 0) { pendingReports.set(id, { status, error }); return; }
  for (let attempt = 0; ; attempt++) {
    try {
      await http.patch(`/api/messages/${id}`, { status, error });
      return;
    } catch (err) {
      if (!isTransient(err)) {
        log.warn(`  Server didn't accept "${status}" for ${id}: ${httpError(err)}`);
        return;
      }
      if (attempt >= REPORT_RETRY_MS.length) {
        pendingReports.set(id, { status, error });
        log.warn(`  Couldn't report "${status}" for ${id} (${httpError(err)}), will retry before the next poll.`);
        return;
      }
      await sleep(REPORT_RETRY_MS[attempt]);
    }
  }
}

// Sends parked reports, oldest first. False if the server is still unreachable.
async function flushReports() {
  for (const [id, { status, error }] of pendingReports) {
    try {
      await http.patch(`/api/messages/${id}`, { status, error });
      log.info(`  Reported "${status}" for ${id} (delayed).`);
    } catch (err) {
      if (isTransient(err)) return false;
      log.warn(`  Server didn't accept "${status}" for ${id}: ${httpError(err)}`);
    }
    pendingReports.delete(id);
  }
  return true;
}

// Gives messages back unprinted, so the server delivers them again later.
async function handBack(messages, why) {
  if (messages.length === 0) return;
  log.info(`  Handing ${messages.length} message(s) back to the server (${why}), they'll print later.`);
  for (const m of messages) await report(m.id, "pending");
}
async function downloadBuffer(filename) {
  const res = await axios.get(`${SERVER_URL}/uploads/${filename}`, {
    responseType: "arraybuffer",
    headers: { "X-API-Key": API_KEY },
    timeout: 30_000,
  });
  return Buffer.from(res.data);
}

// ── Local archive ─────────────────────────────────────────────────────────────
// Saves a copy of every message (text + image) to the local filesystem.
// Archive structure: archive/YYYY-MM-DD/HH-MM-SS_<id8>_{text|image}.*
async function archiveMessage(message, imageBuffer = null) {
  if (!ARCHIVE_ENABLED) return;
  try {
    const d   = new Date(message.created_at + "Z");
    const day = d.toISOString().slice(0, 10);                         // 2026-05-06
    const hms = d.toISOString().slice(11, 19).replace(/:/g, "-");     // 14-30-22
    const id8 = message.id.slice(0, 8);
    const dir = path.join(ARCHIVE_DIR, day);
    fs.mkdirSync(dir, { recursive: true });

    const base = path.join(dir, `${hms}_${id8}`);

    // Save metadata + body as a text file
    const meta = [
      `ID:      ${message.id}`,
      `From:    ${message.sender_name  || "(none)"}`,
      `Email:   ${message.sender_email || "(none)"}`,
      `Source:  ${message.source}`,
      `Time:    ${d.toLocaleString()}`,
      `Printer: ${message.printer_id}`,
      `Status:  ${message.status}`,
      "",
      message.body || "",
    ].join("\n");
    fs.writeFileSync(base + ".txt", meta, "utf8");

    // Save image if present
    if (imageBuffer) {
      const ext  = (message.image_path || ".jpg").match(/\.[^.]+$/)?.[0] || ".jpg";
      fs.writeFileSync(base + ext, imageBuffer);
    }

    log.debug(`[archive] Saved ${path.basename(base)}`);
  } catch (err) {
    log.warn("[archive] Failed to archive message:", err.message);
  }
}

// ── Printing ──────────────────────────────────────────────────────────────────
// Driver mode on macOS/Linux sends plain text, which can't carry custom
// characters, so emoji always print as stand-ins there.
function emojiMode() {
  return output.config().mode === "driver" && !output.IS_WINDOWS ? "text" : printer.emojiMode;
}

async function printModel(model) {
  const opts = { widthDots: printer.widthDots, tempDir: TEMP_DIR };
  if (output.config().mode === "driver") return output.printViaDriver(model, opts);
  const job = await escpos.build(model, { widthDots: printer.widthDots, brightness: BRIGHTNESS, chunkRows: CHUNK_ROWS });
  await output.sendRaw(job, opts);
}

// ── Process one message ───────────────────────────────────────────────────────
// Returns "printed", "failed", or "retry" (nothing was printed and it can be
// tried again later: the printer is unreachable, or the image couldn't be
// fetched from a server that's briefly down).
async function processMessage(message) {
  log.info(`Processing message ${message.id} (source: ${message.source})`);

  // API/email always word-wrap. Web submissions send explicit word_wrap flag.
  const isApi = message.source === "api" || message.source === "email";
  const wrap  = isApi || message.word_wrap !== 0;

  let imageBuffer = null;
  if (message.image_path) {
    try {
      imageBuffer = await downloadBuffer(message.image_path);
    } catch (err) {
      if (isTransient(err)) {
        log.warn(`  Couldn't download the image (${httpError(err)}).`);
        return "retry";
      }
      log.error(`  ✗ Failed: image download ${httpError(err)}`);
      await report(message.id, "failed", `Image download failed: ${httpError(err)}`);
      return "failed";
    }
  }

  let printedJobs = 0;
  try {
    // Archive before printing so we have a copy even if print fails
    await archiveMessage(message, imageBuffer);

    // Usually one receipt; two when the image prints on a separate receipt.
    const jobs = message.kind === "test_page"
      ? [layout.buildTestPage({ widthDots: printer.widthDots })]
      : layout.buildJobs(message, {
          widthDots: printer.widthDots, emojiMode: emojiMode(), wrap, imageBuffer, imageCut: printer.imageCut,
        });
    for (const model of jobs) { await printModel(model); printedJobs++; }
  } catch (err) {
    // Retry only if nothing of this message reached the paper yet.
    if (err.retryable && printedJobs === 0) {
      log.warn(`  ${err.message}`);
      return "retry";
    }
    log.error("  ✗ Failed:", err.message);
    await report(message.id, "failed", err.message);
    return "failed";
  }

  log.info(`  ✓ Message ${message.id} printed`);
  await report(message.id, "printed");
  return "printed";
}

// ── Health heartbeat ──────────────────────────────────────────────────────────
// Touched whenever the loop is alive and the server answers. The Docker
// healthcheck reports "unhealthy" when it's more than a couple of minutes old.
const HEARTBEAT = path.join(TEMP_DIR, "heartbeat");
function heartbeat() {
  try { fs.writeFileSync(HEARTBEAT, new Date().toISOString()); } catch {}
}

// ── Printer back-off ──────────────────────────────────────────────────────────
// While the printer is unreachable, its messages go back to the server and
// polling pauses for a while, so they aren't fetched and handed back every
// few seconds. (The website shows the printer offline meanwhile, which is
// true for anyone sending to it.) Any successful print resets this.
const BACKOFF_MS = [10_000, 20_000, 40_000, 60_000];
let backoffStep = -1;
let nextPollAt  = 0;
function backOff() {
  backoffStep = Math.min(backoffStep + 1, BACKOFF_MS.length - 1);
  nextPollAt  = Date.now() + BACKOFF_MS[backoffStep];
  log.warn(`  Trying again in ${BACKOFF_MS[backoffStep] / 1000} s.`);
}
function printerOk() {
  if (backoffStep >= 0) log.info("Printer is reachable again.");
  backoffStep = -1;
  nextPollAt  = 0;
}

// ── Poll loop ─────────────────────────────────────────────────────────────────
let running  = false;
let stopping = false;
async function poll() {
  if (running || stopping) return;
  if (Date.now() < nextPollAt) { heartbeat(); return; }
  running = true;
  try {
    if (!(await flushReports())) {
      log.warn(`Server still unreachable, ${pendingReports.size} status report(s) waiting.`);
      return;
    }
    const messages = await pollMessages();
    heartbeat();
    if (messages.length === 0) { log.debug("No pending messages"); return; }

    log.info(`Received ${messages.length} new message(s)`);
    for (let i = 0; i < messages.length; i++) {
      if (stopping) { await handBack(messages.slice(i), "client shutting down"); break; }
      const outcome = await processMessage(messages[i]);
      heartbeat();
      if (outcome === "retry") {
        await handBack(messages.slice(i), "not printed yet");
        backOff();
        break;
      }
      if (outcome === "printed") printerOk();
    }
  } catch (err) {
    if (err.response) log.warn(`Server error ${err.response.status}: ${JSON.stringify(err.response.data)}`);
    else log.warn("Poll error:", err.message);
  } finally {
    running = false;
  }
}

// `node client.js --test-page` prints the calibration page once and exits.
// Add `--cols 42` to try a width without changing the website setting (or
// before the server supports it); otherwise the width comes from the server.
async function printTestPageAndExit() {
  try {
    const colsArg = process.argv.indexOf("--cols");
    const cols = colsArg > 0 ? parseInt(process.argv[colsArg + 1], 10) : NaN;
    if (colsArg > 0 && !(cols >= 11 && cols <= 85)) {
      log.error("--cols needs a number of characters per line, e.g. --cols 42");
      process.exit(1);
    }
    if (cols) {
      printer.widthDots = layout.dotsForCols(cols);
    } else {
      const { data } = await http.get("/api/printer-admin/me");
      applySettings(data.printer || {});
    }
    log.info(`Printing test page at ${printer.widthDots} dots to ${output.describe()}…`);
    await printModel(layout.buildTestPage({ widthDots: printer.widthDots }));
    log.info("Test page sent.");
    process.exit(0);
  } catch (err) {
    log.error("Test page failed:", err.response ? `server ${err.response.status}` : err.message);
    process.exit(1);
  }
}

log.info(`PrintBridge Client ${CLIENT_VERSION} starting…`);
log.info(`  Config:        ${CONFIG_PATH}${SERVICE_MODE ? " (service)" : ""}${runtime.IS_SEA ? " (standalone)" : ""}`);
log.info(`  Server:        ${SERVER_URL}`);
log.info(`  Printer:       ${output.describe()}`);
log.info(`  Timezone:      ${process.env.TZ || "(unset — using system default; in Docker that's UTC)"}`);
log.info(`  Archive:       ${ARCHIVE_ENABLED ? ARCHIVE_DIR : "disabled"}`);
for (const [name, replacement] of Object.entries(RETIRED_VARS)) {
  if (process.env[name] !== undefined) log.warn(`  Ignoring ${name} — ${replacement}.`);
}
for (const warning of output.configWarnings()) log.warn(`  ${warning}`);

process.on("unhandledRejection", (err) => log.error("Unhandled promise rejection:", (err && err.stack) || err));
process.on("uncaughtException",  (err) => {
  log.error("Uncaught exception, exiting:", (err && err.stack) || err);
  process.exit(1);
});

// ── Shutdown ──────────────────────────────────────────────────────────────────
// `docker compose stop`, a service stop, or Ctrl+C: finish the message being
// printed, hand the rest of the batch back to the server, send any waiting
// status reports, then exit. Capped at 20 s (Docker waits 30 s by default in
// the example compose file before killing).
async function shutdown(signal, interval) {
  if (stopping) return;
  stopping = true;
  clearInterval(interval);
  log.info(`${signal} received, finishing up…`);
  setTimeout(() => { log.warn("Shutdown took over 20 s, exiting anyway."); process.exit(1); }, 20_000).unref();
  while (running) await sleep(100);
  await flushReports().catch(() => {});
  if (pendingReports.size > 0) {
    log.warn(`${pendingReports.size} status report(s) couldn't be sent; the website will show those messages as printing.`);
  }
  log.info("Shutting down.");
  process.exit(0);
}

if (process.argv.includes("--test-page")) {
  printTestPageAndExit();
} else {
  log.info(`  Poll interval: ${POLL_MS}ms`);
  poll();
  const interval = setInterval(poll, POLL_MS);
  process.on("SIGINT",  () => shutdown("SIGINT", interval));
  process.on("SIGTERM", () => shutdown("SIGTERM", interval));
}
