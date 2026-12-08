// Consistent snapshot of the live SQLite database, safe while the server runs.
//
//   node scripts/backup-db.js <output-file> [db-path]
//
// Uses SQLite's online backup API (no lock-out, WAL-aware), switches the copy
// to a standalone rollback-journal file, then checks it with integrity_check.
// Exits non-zero unless the copy is good. scripts/deploy.ps1 copies this file
// into the running container and runs it there, so it also has to work on
// older images: run from outside /app, set NODE_PATH=/app/node_modules.
//
// Plain ASCII on purpose: it is passed through Windows PowerShell.

"use strict";

const fs       = require("fs");
const path     = require("path");
const Database = require("better-sqlite3");

const out = process.argv[2];
const src = process.argv[3] ||
  path.join(process.env.DATA_DIR || "/app/data", "db", "printbridge.db");

if (!out) {
  console.error("usage: node backup-db.js <output-file> [db-path]");
  process.exit(2);
}

(async () => {
  try {
    for (const f of [out, out + "-wal", out + "-shm"]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }

    const db = new Database(src, { fileMustExist: true });
    await db.backup(out);
    db.close();

    const copy = new Database(out);
    copy.pragma("journal_mode = DELETE");
    const check    = copy.pragma("integrity_check", { simple: true });
    const printers = copy.prepare("SELECT COUNT(*) AS n FROM printers").get().n;
    const messages = copy.prepare("SELECT COUNT(*) AS n FROM messages").get().n;
    copy.close();

    if (check !== "ok") {
      console.error("backup failed: integrity_check says " + check);
      process.exit(1);
    }
    const bytes = fs.statSync(out).size;
    console.log(`ok ${out} ${bytes} bytes, ${printers} printers, ${messages} messages`);
  } catch (err) {
    console.error("backup failed: " + err.message);
    process.exit(1);
  }
})();
