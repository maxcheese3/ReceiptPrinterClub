/**
 * runtime.js — where things live, in dev mode and in the standalone binary.
 *
 * Plain `node client.js`: BASE_DIR is this folder, exactly as before.
 * Single-executable (SEA) build: there is no folder of files, so BASE_DIR
 * is the folder containing the executable — its `.env`, `archive/` and
 * `logs/` sit next to it, which is also how existing installs migrate
 * (copy the binary next to the old `client/.env`). The PowerShell helpers
 * are embedded as SEA assets and extracted on demand (scriptPath()).
 */

"use strict";

const fs   = require("fs");
const path = require("path");

let sea = null;
try { sea = require("node:sea"); } catch { /* older Node / dev — not a SEA */ }

const IS_SEA   = !!(sea && sea.isSea && sea.isSea());
const EXE_PATH = process.execPath;
const BASE_DIR = IS_SEA ? path.dirname(EXE_PATH) : __dirname;

// The .env to read: explicit --config / PRINTBRIDGE_CLIENT_CONFIG first,
// then next to the executable (or this folder in dev), then ./ .env.
function resolveConfigPath(explicit) {
  const wanted = explicit || process.env.PRINTBRIDGE_CLIENT_CONFIG || "";
  if (wanted) return path.resolve(wanted);
  const candidates = [path.join(BASE_DIR, ".env"), path.join(process.cwd(), ".env")];
  return candidates.find((c) => fs.existsSync(c)) || candidates[0];
}

const extracted = new Map();

// Path to a bundled helper script (print-raw.ps1 / print-text.ps1). In the
// SEA build the script is an embedded asset with no real path, so it is
// written into the temp dir (once per content) and run from there.
function scriptPath(name, tempDir) {
  if (!IS_SEA) return path.join(__dirname, name);
  const text = sea.getAsset(name, "utf8");
  const dir = path.join(tempDir, "scripts");
  const dest = path.join(dir, name);
  if (extracted.get(name) !== text) {
    fs.mkdirSync(dir, { recursive: true });
    let current = null;
    try { current = fs.readFileSync(dest, "utf8"); } catch {}
    if (current !== text) fs.writeFileSync(dest, text, "utf8");
    extracted.set(name, text);
  }
  return dest;
}

module.exports = { IS_SEA, EXE_PATH, BASE_DIR, resolveConfigPath, scriptPath };
