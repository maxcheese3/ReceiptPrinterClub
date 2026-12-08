require("dotenv").config();

const express  = require("express");
const fs       = require("fs");
const path     = require("path");
const cors     = require("cors");
const helmet   = require("helmet");
const morgan   = require("morgan");

const { apiLimiter }   = require("./middleware/rateLimiter");
const messagesRouter   = require("./routes/messages");
const printersRouter   = require("./routes/printers");
const adminRouter         = require("./routes/admin");
const subscriptionsRouter  = require("./routes/subscriptions");
const printerAdminRouter   = require("./routes/printerAdmin");
const feedPoller          = require("./services/feedPoller");
const { startSmtpServer } = require("./services/smtp");
const db                  = require("./db");

const app  = express();
let shuttingDown = false;

// Trust Caddy/Cloudflare proxy so req.ip reflects the real client IP.
// Accepts a hop count (1, 2, ...), "true", or "0"/"false" to disable.
if (process.env.TRUST_PROXY !== undefined && process.env.TRUST_PROXY !== "") {
  const raw = String(process.env.TRUST_PROXY).trim();
  const value = raw === "true" ? true
    : /^\d+$/.test(raw) ? parseInt(raw, 10)
    : false;
  app.set("trust proxy", value);
}
const PORT = parseInt(process.env.PORT || "3000", 10);

// ── Security & logging ────────────────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc:  ["'self'", "'unsafe-inline'"],   // needed for inline scripts in UI
      styleSrc:   ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc:    ["'self'", "https://fonts.gstatic.com"],
      imgSrc:     ["'self'", "data:"],
    },
  },
}));
app.use(cors());
// The container healthcheck hits /health every 15 s; keep it out of the log.
app.use(morgan("combined", { skip: (req) => req.path === "/health" }));

// ── Body parsers ──────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ── Static files ──────────────────────────────────────────────────────────────
const PUBLIC_DIR = path.join(__dirname, "../public");
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, "../../data/uploads");

app.use(express.static(PUBLIC_DIR));
app.use("/uploads", express.static(UPLOAD_DIR));

// ── API routes ────────────────────────────────────────────────────────────────
app.use("/api", apiLimiter);
app.use("/api/printers", printersRouter);
app.use("/api/messages", messagesRouter);
app.use("/api/admin",         adminRouter);
app.use("/api/subscriptions",  subscriptionsRouter);
app.use("/api/printer-admin", printerAdminRouter);

// ── Health check ──────────────────────────────────────────────────────────────
// Used by the Docker healthcheck and the deploy script. "ok" means the
// database answers AND the data volume is writable: a volume owned by the
// wrong user (SQLITE_READONLY on every write) used to pass a plain "ok".
// This route is public, so failures return a bare 503 and the reason is
// only logged (once per distinct reason, not every 15 s).
let lastHealthError = null;
function checkHealth() {
  const W = fs.constants.W_OK;
  fs.accessSync(path.dirname(db.DB_PATH), W);
  for (const f of [db.DB_PATH, db.DB_PATH + "-wal", db.DB_PATH + "-shm"]) {
    if (fs.existsSync(f)) fs.accessSync(f, W);
  }
  fs.accessSync(UPLOAD_DIR, W);
  db.getDb().prepare("SELECT 1").get();
}
app.get("/health", (_req, res) => {
  if (shuttingDown) return res.status(503).json({ status: "error" });
  try {
    checkHealth();
    if (lastHealthError) console.log("[health] OK again");
    lastHealthError = null;
    return res.json({ status: "ok", version: process.env.APP_VERSION || undefined, ts: new Date().toISOString() });
  } catch (err) {
    if (err.message !== lastHealthError) console.error("[health] Unhealthy:", err.message);
    lastHealthError = err.message;
    return res.status(503).json({ status: "error" });
  }
});

// ── SPA fallback ──────────────────────────────────────────────────────────────
app.get("*", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

// ── Start ─────────────────────────────────────────────────────────────────────
feedPoller.start();
const httpServer = app.listen(PORT, () => {
  console.log(`[HTTP] PrintBridge server running on port ${PORT}`);
});

const smtpServer = startSmtpServer();

// ── Shutdown ──────────────────────────────────────────────────────────────────
// `docker compose stop` sends SIGTERM. Stop taking work, let in-flight
// requests finish, close the database cleanly, and exit — rather than being
// killed after the grace period. Requests still open after 5 s are cut off;
// anything else still holding the process after 10 s gets a forced exit.
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal} received, closing…`);

  setTimeout(() => {
    console.error("[shutdown] Timed out after 10 s, forcing exit");
    process.exit(1);
  }, 10_000).unref();
  setTimeout(() => httpServer.closeAllConnections(), 5_000).unref();

  feedPoller.stop();
  const httpClosed = new Promise((resolve) => httpServer.close(() => resolve()));
  const smtpClosed = new Promise((resolve) => smtpServer.close(() => resolve()));
  Promise.all([httpClosed, smtpClosed]).then(() => {
    try { db.closeDb(); } catch (err) { console.error("[shutdown] Closing the database failed:", err.message); }
    console.log("[shutdown] Done.");
    process.exit(0);
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));
