/**
 * output.js — gets a finished job to the printer.
 *
 * Normal path (PRINT_MODE=escpos, the default): raw ESC/POS bytes from
 * escpos.js, delivered one of four ways, first match wins —
 *   PRINTER_DEVICE set   → written straight to the device file
 *                          (/dev/usb/lp0, Bluetooth /dev/rfcomm0, macOS /dev/cu.*)
 *   PRINTER_HOST set     → sent straight to a network printer's raw port
 *                          (TCP 9100 unless PRINTER_PORT says otherwise)
 *   Windows              → the Windows print spooler as a RAW job (print-raw.ps1)
 *   macOS / Linux        → CUPS with `lp -o raw`, so CUPS passes bytes untouched
 *
 * An error marked `retryable` means nothing reached the printer (it's off,
 * unplugged or unreachable), so the message can safely be printed later.
 * Any error after bytes may have gone out is final, so a receipt is never
 * printed twice.
 *
 * Fallback (PRINT_MODE=driver): for printers that ignore ESC/POS, such as the
 * raster-only Star TSP100. The same receipt model is handed to the OS driver —
 * plain text through CUPS on macOS/Linux, GDI drawing on Windows. Line breaks
 * and sizes match the ESC/POS output; bold, underline and banners are
 * best-effort.
 */

"use strict";

const fs           = require("fs");
const net          = require("net");
const path         = require("path");
const { spawn, execFile } = require("child_process");
const Jimp         = require("jimp");
const { colsFor }  = require("./layout");
const { lineSpacing } = require("./escpos");

const IS_WINDOWS = process.platform === "win32";
const DOTS_PER_INCH = 203;
const DOTS_PER_MM   = 8;    // printhead pitch: 576 dots is exactly 72mm

const PS_RAW   = path.join(__dirname, "print-raw.ps1");
const PS_TEXT  = path.join(__dirname, "print-text.ps1");

const DEFAULT_PORT = 9100;

function parsePort(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function config() {
  const mode = (process.env.PRINT_MODE || "escpos").toLowerCase();
  return {
    device:      process.env.PRINTER_DEVICE || "",
    host:        (process.env.PRINTER_HOST || "").trim(),
    port:        parsePort(process.env.PRINTER_PORT) || DEFAULT_PORT,
    printerName: process.env.PRINTER_NAME   || "",
    mode:        mode === "driver" ? "driver" : "escpos",
    cupsMedia:   process.env.PRINT_CUPS_MEDIA || "",
  };
}

/** Settings that conflict or are ignored, for the startup log. */
function configWarnings() {
  const c = config();
  const warnings = [];
  if (process.env.PRINTER_PORT && !parsePort(process.env.PRINTER_PORT)) {
    warnings.push(`PRINTER_PORT "${process.env.PRINTER_PORT}" isn't a port number, using ${DEFAULT_PORT}.`);
  }
  if (c.mode === "driver") {
    if (c.device) warnings.push("PRINTER_DEVICE is ignored with PRINT_MODE=driver (driver mode prints through the OS print queue).");
    if (c.host)   warnings.push("PRINTER_HOST is ignored with PRINT_MODE=driver (driver mode prints through the OS print queue).");
  } else {
    if (c.device && c.host) warnings.push("PRINTER_DEVICE and PRINTER_HOST are both set, using PRINTER_DEVICE.");
    if ((c.device || c.host) && c.printerName) {
      warnings.push(`PRINTER_NAME is ignored while ${c.device ? "PRINTER_DEVICE" : "PRINTER_HOST"} is set.`);
    }
  }
  return warnings;
}

function retryable(err) {
  err.retryable = true;
  return err;
}

function tempFile(tempDir, ext) {
  return path.join(tempDir, `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
}

async function withTempFile(tempDir, ext, contents, fn) {
  const file = tempFile(tempDir, ext);
  fs.writeFileSync(file, contents);
  try { return await fn(file); }
  finally { try { fs.unlinkSync(file); } catch {} }
}

// ── Transports ────────────────────────────────────────────────────────────────
// A device that isn't there (printer off or unplugged) is retryable: nothing
// was written. Permission problems are not — they won't fix themselves.
const DEVICE_GONE = new Set(["ENOENT", "ENODEV", "ENXIO"]);

function writeToDevice(device, bytes) {
  let fd;
  try {
    fd = fs.openSync(device, "w");
  } catch (err) {
    if (DEVICE_GONE.has(err.code)) {
      throw retryable(new Error(`Printer device ${device} isn't there (${err.code}) — is the printer on and plugged in?`));
    }
    throw new Error(`Device open failed (${device}): ${err.message}\n` +
      "Make sure you have write permission: sudo usermod -aG lp $USER");
  }
  try {
    fs.writeSync(fd, bytes, 0, bytes.length);
  } catch (err) {
    throw new Error(`Device write failed (${device}): ${err.message}`);
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// Raw TCP ("JetDirect", port 9100): connect, send the job, close our side,
// then wait for the printer to close its side. Errors before the connection
// opens are retryable; after that, bytes may have reached the printer.
const TCP_CONNECT_TIMEOUT_MS = 5_000;
const TCP_IDLE_TIMEOUT_MS    = 30_000;  // printer stopped taking data (paper out, jammed)
const TCP_CLOSE_WAIT_MS      = 10_000;  // after the last byte, for the printer to hang up

function sendTcp(host, port, bytes) {
  return new Promise((resolve, reject) => {
    const where = `${host}:${port}`;
    let connected = false;
    let settled   = false;
    let closeWait = null;

    const socket = net.connect({ host, port });
    const connectTimer = setTimeout(() => {
      finish(retryable(new Error(`Printer at ${where} didn't answer within ${TCP_CONNECT_TIMEOUT_MS / 1000} s — is it on?`)));
    }, TCP_CONNECT_TIMEOUT_MS);

    function finish(err) {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(closeWait);
      if (err) { socket.destroy(); reject(err); }
      else     { socket.destroy(); resolve(); }
    }

    socket.on("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      socket.setTimeout(TCP_IDLE_TIMEOUT_MS);
      socket.resume();       // read and discard any status bytes the printer sends
      socket.end(bytes);     // send the whole job, then close our side
    });
    // Every byte is with the OS, which keeps delivering it even after we
    // close. Most printers hang up once they've read it all; if this one
    // doesn't, stop waiting after a while. Quiet from here on means the
    // printer is busy printing, not stuck, so the idle timeout no longer applies.
    socket.on("finish", () => {
      socket.setTimeout(0);
      closeWait = setTimeout(() => finish(), TCP_CLOSE_WAIT_MS);
    });
    socket.on("timeout", () => {
      finish(new Error(`Printer at ${where} stopped taking data for ${TCP_IDLE_TIMEOUT_MS / 1000} s (paper out or jammed?)`));
    });
    socket.on("error", (err) => {
      finish(connected
        ? new Error(`Network print to ${where} failed: ${err.message}`)
        : retryable(new Error(`Can't reach the printer at ${where}: ${err.code || err.message}`)));
    });
    socket.on("close", () => finish());
  });
}

function lp(filePath, printerName, options) {
  return new Promise((resolve, reject) => {
    const args = [...options];
    if (printerName) args.push("-d", printerName);
    args.push(filePath);
    execFile("lp", args, (err, _stdout, stderr) => {
      if (err) reject(new Error("lp failed: " + (stderr || err.message)));
      else resolve();
    });
  });
}

function runPowerShell(scriptPath, args = [], stdinText = null) {
  return new Promise((resolve, reject) => {
    const ps = spawn("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", scriptPath, ...args,
    ], { stdio: ["pipe", "pipe", "pipe"] });

    let stderr = "";
    ps.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    ps.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderr.trim() || `PowerShell exit ${code}`)));
    ps.on("error", (err) => reject(new Error("PowerShell spawn failed: " + err.message)));

    if (stdinText !== null) {
      ps.stdin.write("﻿", "utf8"); // BOM so PowerShell reads UTF-8
      ps.stdin.write(stdinText, "utf8");
    }
    ps.stdin.end();
  });
}

/** Sends a raw ESC/POS job. */
async function sendRaw(bytes, { tempDir }) {
  const c = config();
  if (c.device) return writeToDevice(c.device, bytes);
  if (c.host)   return sendTcp(c.host, c.port, bytes);
  if (IS_WINDOWS) {
    return withTempFile(tempDir, "bin", bytes, (file) => {
      const args = ["-Path", file];
      if (c.printerName) args.push("-PrinterName", c.printerName);
      return runPowerShell(PS_RAW, args);
    });
  }
  return withTempFile(tempDir, "bin", bytes, (file) => lp(file, c.printerName, ["-o", "raw"]));
}

// ── Driver fallback ───────────────────────────────────────────────────────────
// Splits the model into print jobs: consecutive text lines, then each image.
// A gap joins the text job before it, as an empty line of its own height.
function driverJobs(model) {
  const jobs = [];
  for (const block of model) {
    const last = jobs[jobs.length - 1];
    if (block.type === "line" || block.type === "gap") {
      if (last && last.type === "text") last.lines.push(block);
      else if (block.type === "line") jobs.push({ type: "text", lines: [block] });
    } else {
      jobs.push(block);
    }
  }
  return jobs;
}

function spanText(span, realEmoji) {
  if (!span.emoji) return span.text;
  return realEmoji ? span.raw : span.fallback;
}

async function rasterToImage(rows, widthDots) {
  const img = new Jimp(widthDots, rows.length, 0xffffffff);
  rows.forEach((row, y) => {
    for (let x = 0; x < widthDots; x++) {
      if (row[x >> 3] & (0x80 >> (x & 7))) img.setPixelColor(0x000000ff, x, y);
    }
  });
  return img;
}

async function blockImage(block, widthDots) {
  if (block.type === "raster") return rasterToImage(block.rows, block.widthDots);
  const img = await Jimp.read(block.buffer);
  return img.resize(widthDots, Jimp.AUTO);
}

// CUPS plain text: one cpi/lpi per job, so each run of same-size lines is its
// own job. cpi is set so a line of `cols` characters fills the printable width,
// which keeps line breaks identical to ESC/POS output.
const CUPS_PAGE = [
  "-o", "orientation-requested=3", // portrait — never auto-rotate
  "-o", "page-left=0", "-o", "page-right=0",
  "-o", "page-top=0",  "-o", "page-bottom=0",
];
const NO_CUT = ["-o", "DocCutType=0NoCutDoc"]; // Star driver: don't cut between jobs

async function cupsDriver(model, { widthDots, tempDir }) {
  const c = config();
  // Driver page sizes are whole points, rounded down: 72mm paper is 204pt.
  const widthIn = Math.floor(widthDots / DOTS_PER_MM / 25.4 * 72) / 72;
  // Star's long receipt media for the paper width; override with PRINT_CUPS_MEDIA.
  const media = c.cupsMedia || (widthDots >= 500 ? "X72MMY2000MM" : "X50D8MMY2000MM");

  const jobs = [];
  for (const job of driverJobs(model)) {
    if (job.type !== "text") { jobs.push(job); continue; }
    for (const l of job.lines) {
      // A text job has one line pitch, so a gap can't be sized independently
      // of the text; it's left out.
      if (l.type === "gap") continue;
      const last = jobs[jobs.length - 1];
      if (last && last.type === "text" && last.size === l.size) last.lines.push(l);
      else jobs.push({ type: "text", size: l.size, lines: [l] });
    }
  }

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    const cut = i === jobs.length - 1 ? [] : NO_CUT;
    if (job.type === "text") {
      // Rounded up: CUPS fits only whole characters, so a cpi even slightly too
      // low wraps the last character of a full line onto a line of its own.
      const cpi = (Math.ceil(colsFor(widthDots, job.size) / widthIn * 100) / 100).toFixed(2);
      const lpi = (DOTS_PER_INCH / lineSpacing(job.size, false)).toFixed(2);
      const text = job.lines.map((l) => l.spans.map((s) => spanText(s, false)).join("")).join("\n");
      const options = [...CUPS_PAGE, "-o", `media=${media}`, "-o", `cpi=${cpi}`, "-o", `lpi=${lpi}`, ...cut];
      await withTempFile(tempDir, "txt", text, (file) => lp(file, c.printerName, options));
    } else {
      const img = await blockImage(job, widthDots);
      const widthMm  = (widthDots / DOTS_PER_INCH * 25.4).toFixed(1);
      // Page sized to the image; on long receipt media the image would be
      // centred on a 2m page with a metre of blank paper before it.
      const heightMm = Math.min(2000, Math.max(25.4, img.getHeight() * 25.4 / DOTS_PER_INCH)).toFixed(1);
      const options = [
        ...CUPS_PAGE, "-o", `media=Custom.${widthMm}x${heightMm}mm`,
        "-o", `ppi=${DOTS_PER_INCH}`, ...cut,
      ];
      await withTempFile(tempDir, "png", await img.getBufferAsync(Jimp.MIME_PNG), (file) => lp(file, c.printerName, options));
    }
  }
}

// Windows GDI: the whole receipt is one print-text.ps1 job, so the driver cuts
// once at the end, as with ESC/POS. Each line is drawn in Lucida Console at a
// point size chosen so `cols` characters fill the width (Lucida's advance is
// 0.6em), stretched to the printer font's character height; pictures are drawn
// in place at the printer's width.
async function windowsDriver(model, { widthDots, tempDir }) {
  const c = config();
  const nameArgs = c.printerName ? ["-PrinterName", c.printerName] : [];
  const toPt = (dots) => +(dots / DOTS_PER_INCH * 72).toFixed(2);
  const widthPt = widthDots / DOTS_PER_INCH * 72;

  const files = [];
  try {
    const lines = [];
    for (const block of model) {
      if (block.type === "gap") {
        lines.push({ pt: 1, lh: toPt(block.dots), invert: false, spans: [] });
      } else if (block.type === "line") {
        const cellW = widthPt / colsFor(widthDots, block.size);
        lines.push({
          pt: +(cellW / 0.6).toFixed(2),
          cw: +cellW.toFixed(3),
          lh: toPt(lineSpacing(block.size, block.tight)),
          ch: toPt(block.size.cellH),
          invert: block.invert,
          spans: block.spans.map((s) => ({ t: spanText(s, true), b: s.bold, u: s.underline, e: !!s.emoji })),
        });
      } else {
        const img = await blockImage(block, widthDots);
        const file = tempFile(tempDir, "bmp");
        fs.writeFileSync(file, await img.getBufferAsync(Jimp.MIME_BMP));
        files.push(file);
        lines.push({ img: file, w: toPt(widthDots), h: toPt(img.getHeight()) });
      }
    }
    await runPowerShell(PS_TEXT, nameArgs, JSON.stringify({ lines }));
  } finally {
    for (const file of files) { try { fs.unlinkSync(file); } catch {} }
  }
}

/** Prints a receipt model through the OS print driver (PRINT_MODE=driver). */
async function printViaDriver(model, opts) {
  return IS_WINDOWS ? windowsDriver(model, opts) : cupsDriver(model, opts);
}

/** Where jobs go, for the startup log. */
function describe() {
  const c = config();
  const queue = c.printerName ? `${IS_WINDOWS ? "Windows printer" : "CUPS queue"} "${c.printerName}"`
    : IS_WINDOWS ? "Windows default printer" : "CUPS default printer";
  if (c.mode === "driver") return `${queue} (driver mode)`;
  const where = c.device ? `device ${c.device}`
    : c.host ? `network printer ${c.host}:${c.port}`
    : queue;
  return `${where} (ESC/POS)`;
}

module.exports = { config, configWarnings, sendRaw, printViaDriver, describe, IS_WINDOWS };
