/**
 * build-sea.js — build the standalone (no-Node-installed) client binary.
 *
 *   npm run build:sea
 *
 * Bundles client.js into one file with esbuild, copies the current node
 * binary, and injects the app as a Node SEA blob with postject. Run it on
 * the platform/architecture you want a binary for — a SEA can only wrap a
 * node binary built for the same target (CI builds each one on its own
 * runner; see .github/workflows/client-sea.yml).
 *
 * Output: dist/printbridge-client[.exe] plus the intermediate bundle/blob.
 * The .ps1 helpers ride along as SEA assets (runtime.js extracts them).
 * macOS: the copied binary is re-signed ad-hoc after injection, since the
 * injection itself invalidates the original signature.
 */

"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const CLIENT_DIR = path.join(__dirname, "..");
const DIST = path.join(CLIENT_DIR, "dist");
const IS_WINDOWS = process.platform === "win32";
const TARGET = path.join(DIST, IS_WINDOWS ? "printbridge-client.exe" : "printbridge-client");
const BUNDLE = path.join(DIST, "client.bundle.cjs");
const BLOB = path.join(DIST, "sea-prep.blob");
const SEA_CONFIG = path.join(DIST, "sea-config.json");
const SENTINEL_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

async function main() {
  fs.mkdirSync(DIST, { recursive: true });

  console.log("Bundling client.js …");
  const esbuild = require("esbuild");
  await esbuild.build({
    entryPoints: [path.join(CLIENT_DIR, "client.js")],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "cjs",
    outfile: BUNDLE,
    logLevel: "warning",
  });

  console.log(`Copying node binary -> ${TARGET}`);
  fs.copyFileSync(process.execPath, TARGET);
  if (!IS_WINDOWS) fs.chmodSync(TARGET, 0o755);

  const config = {
    main: BUNDLE,
    output: BLOB,
    disableExperimentalSEAWarning: true,
    useCodeCache: true,
    assets: {
      "print-raw.ps1": path.join(CLIENT_DIR, "print-raw.ps1"),
      "print-text.ps1": path.join(CLIENT_DIR, "print-text.ps1"),
    },
  };
  fs.writeFileSync(SEA_CONFIG, JSON.stringify(config, null, 2));
  console.log("Generating SEA blob …");
  execFileSync(process.execPath, ["--experimental-sea-config", SEA_CONFIG], { stdio: "inherit" });

  console.log("Injecting blob into the copied binary …");
  const { inject } = require("postject");
  await inject(TARGET, "NODE_SEA_BLOB", fs.readFileSync(BLOB), {
    sentinelFuse: SENTINEL_FUSE,
    ...(process.platform === "darwin" ? { machoSegmentName: "NODE_SEA" } : {}),
  });

  if (process.platform === "darwin") {
    console.log("Ad-hoc signing (post-injection) …");
    execFileSync("codesign", ["--force", "--sign", "-", TARGET], { stdio: "inherit" });
  }

  const size = fs.statSync(TARGET).size;
  console.log(`Done: ${TARGET} (${(size / 1_000_000).toFixed(1)} MB)`);
}

main().catch((err) => { console.error(err); process.exit(1); });
