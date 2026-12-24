/**
 * install-service.js — installs the PrintBridge client as a background
 * service so it starts automatically on boot.
 *
 * Works the same in both shapes of the client:
 *   standalone binary:  printbridge-client install-service [remove]
 *   plain node (dev):   node install-service.js [remove]
 *
 * Windows uses sc.exe directly (no node-windows wrapper): the service runs
 * this executable — or `node client.js` in dev — with --service, which also
 * logs to logs/client.log next to the executable. macOS writes the same
 * LaunchAgent as before, pointed at the executable. Linux writes a systemd
 * unit and prints the sudo commands to enable it.
 *
 * The service reads .env from next to the executable each time it starts,
 * so settings aren't copied into the service. Edit .env and restart the
 * service to change them.
 */

"use strict";

const path = require("path");
const fs   = require("fs");
const os   = require("os");
const { execFileSync, spawnSync } = require("child_process");
const runtime = require("./runtime");

const IS_WINDOWS = process.platform === "win32";
const IS_MAC     = process.platform === "darwin";
const WIN_SERVICE = "PrintBridgeClient";

// What the service runs: the standalone binary itself, or (dev) node+client.js.
function targetCommand(configArg) {
  const extra = configArg ? ["--config", path.resolve(configArg)] : [];
  if (runtime.IS_SEA) return { file: runtime.EXE_PATH, args: ["--service", ...extra] };
  return { file: process.execPath, args: [path.join(runtime.BASE_DIR, "client.js"), "--service", ...extra] };
}

const quoteWin = (s) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
function windowsCommandLine(configArg) {
  const t = targetCommand(configArg);
  return [t.file, ...t.args].map(quoteWin).join(" ");
}
function shellCommand(configArg) {
  const t = targetCommand(configArg);
  return [t.file, ...t.args].map((s) => (/[\s"']/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s)).join(" ");
}

// ── Windows — sc.exe ─────────────────────────────────────────────────────────
function sc(args) {
  const r = spawnSync("sc.exe", args, { encoding: "utf8" });
  const out = `${r.stdout || ""}${r.stderr || ""}`.trim();
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(out || `sc.exe exited ${r.status}`);
  return out;
}

function windowsInstall(configArg) {
  const binPath = windowsCommandLine(configArg);
  // Replace any existing registration so re-running after an update (or a
  // move to the standalone binary) points at the current executable.
  try { sc(["stop", WIN_SERVICE]); } catch {}
  try { sc(["delete", WIN_SERVICE]); } catch {}
  try {
    sc(["create", WIN_SERVICE, "binPath=", binPath, "start=", "auto", "DisplayName=", "PrintBridge Client"]);
    sc(["description", WIN_SERVICE, "Polls the PrintBridge server and prints messages to the local printer."]);
    sc(["failure", WIN_SERVICE, "reset=", "86400", "actions=", "restart/5000/restart/60000/restart/300000"]);
    sc(["start", WIN_SERVICE]);
  } catch (err) {
    if (/Access is denied|error 5\b|FAILED 5/i.test(err.message))
      throw new Error("Installing the Windows service needs Administrator rights — open a terminal as Administrator and run the command again.");
    throw err;
  }
  console.log("✓ PrintBridge Client service installed and started.");
  console.log("  It starts automatically on Windows boot.");
  console.log(`  Service command: ${binPath}`);
  console.log(`  Logs: ${path.join(runtime.BASE_DIR, "logs", "client.log")}`);
}

function windowsRemove() {
  try { sc(["stop", WIN_SERVICE]); } catch {}
  try {
    sc(["delete", WIN_SERVICE]);
    console.log("✓ PrintBridge Client service removed.");
  } catch (err) {
    if (/does not exist|1060/i.test(err.message)) console.log("PrintBridge Client service is not installed.");
    else if (/Access is denied|error 5\b|FAILED 5/i.test(err.message))
      throw new Error("Removing the Windows service needs Administrator rights — open a terminal as Administrator and run the command again.");
    else throw err;
  }
}

// ── macOS — launchd LaunchAgent ──────────────────────────────────────────────
const PLIST_ID = "com.printbridge.client";
const xmlEscape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function macInstall(configArg) {
  const agentsDir = path.join(os.homedir(), "Library", "LaunchAgents");
  const logDir = path.join(os.homedir(), "Library", "Logs", "PrintBridge");
  const plistPath = path.join(agentsDir, `${PLIST_ID}.plist`);
  const t = targetCommand(configArg);
  const programArgs = [t.file, ...t.args].map((a) => `\t\t<string>${xmlEscape(a)}</string>`).join("\n");

  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${PLIST_ID}</string>

\t<key>ProgramArguments</key>
\t<array>
${programArgs}
\t</array>

\t<key>WorkingDirectory</key>
\t<string>${xmlEscape(runtime.BASE_DIR)}</string>

\t<!-- Start at login and keep alive if it crashes -->
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>

\t<key>StandardOutPath</key>
\t<string>${xmlEscape(path.join(logDir, "client.log"))}</string>
\t<key>StandardErrorPath</key>
\t<string>${xmlEscape(path.join(logDir, "client.error.log"))}</string>
\t<key>ThrottleInterval</key>
\t<integer>10</integer>
</dict>
</plist>
`;
  fs.writeFileSync(plistPath, plist, "utf8");
  console.log(`✓ Plist written: ${plistPath}`);
  try { execFileSync("launchctl", ["unload", plistPath], { stdio: "ignore" }); } catch {}
  try {
    execFileSync("launchctl", ["load", plistPath]);
    console.log("✓ PrintBridge Client service loaded and started.");
  } catch {
    console.log("You can load it manually:");
    console.log(`  launchctl load ${plistPath}`);
  }
  console.log(`  Logs: ${logDir} and ${path.join(runtime.BASE_DIR, "logs", "client.log")}`);
}

function macRemove() {
  const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${PLIST_ID}.plist`);
  try { execFileSync("launchctl", ["unload", plistPath], { stdio: "ignore" }); } catch {}
  try { execFileSync("launchctl", ["bootout", `gui/${os.userInfo().uid}`, plistPath], { stdio: "ignore" }); } catch {}
  try {
    fs.unlinkSync(plistPath);
    console.log("✓ PrintBridge Client service removed.");
  } catch (err) {
    if (err.code === "ENOENT") console.log("PrintBridge Client service is not installed.");
    else throw err;
  }
}

// ── Linux — systemd unit (installed manually, as before) ─────────────────────
function linuxUnit(configArg) {
  return `[Unit]
Description=PrintBridge Client
After=network.target

[Service]
Type=simple
WorkingDirectory=${runtime.BASE_DIR}
ExecStart=${shellCommand(configArg)}
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
`;
}

function linuxInstall(configArg) {
  const unitName = "printbridge-client";
  const outPath = path.join(runtime.BASE_DIR, `${unitName}.service`);
  fs.writeFileSync(outPath, linuxUnit(configArg), "utf8");
  console.log(`✓ systemd unit written: ${outPath}`);
  console.log("\nInstall it with:");
  console.log(`  sudo cp ${outPath} /etc/systemd/system/`);
  console.log("  sudo systemctl daemon-reload");
  console.log(`  sudo systemctl enable --now ${unitName}`);
  console.log("\nView logs:");
  console.log(`  journalctl -u ${unitName} -f`);
}

function linuxRemove() {
  const outPath = path.join(runtime.BASE_DIR, "printbridge-client.service");
  try { fs.unlinkSync(outPath); console.log(`✓ Removed ${outPath}`); } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  console.log("If you installed the unit, also run:");
  console.log("  sudo systemctl disable --now printbridge-client");
  console.log("  sudo rm /etc/systemd/system/printbridge-client.service");
}

// ── Entry points ─────────────────────────────────────────────────────────────
/** Run install/remove. Returns a process exit code. */
function run(action, { configArg = "" } = {}) {
  try {
    if (IS_WINDOWS) action === "remove" ? windowsRemove() : windowsInstall(configArg);
    else if (IS_MAC) action === "remove" ? macRemove() : macInstall(configArg);
    else action === "remove" ? linuxRemove() : linuxInstall(configArg);
    return 0;
  } catch (err) {
    console.error(`✗ ${err.message}`);
    return 1;
  }
}

module.exports = { run, targetCommand, linuxUnit };

if (require.main === module) {
  const i = process.argv.indexOf("--config");
  const eq = process.argv.find((a) => a.startsWith("--config="));
  const configArg = eq ? eq.slice(9) : i >= 0 ? process.argv[i + 1] || "" : "";
  const action = process.argv.includes("remove") ? "remove" : "install";
  process.exit(run(action, { configArg }));
}
