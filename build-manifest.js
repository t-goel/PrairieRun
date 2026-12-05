#!/usr/bin/env node
// Builds a per-browser manifest from the shared source of truth.
//
//   node build-manifest.js --target=chrome [--check]
//   node build-manifest.js --target=firefox [--out=dist-firefox] [--gecko-id=...]
//
// One codebase, two generated manifests: the Chrome manifest keeps the
// single-file `service_worker` background, and the Firefox manifest uses a
// `scripts`-array background plus the stable `browser_specific_settings.gecko`
// identity Firefox needs for OAuth (`identity.getRedirectURL()` changes on
// every temporary install without a pinned ID). The scripts array (rather
// than `service_worker`, which Firefox only enables on 121+) keeps the
// extension working on pre-121 Firefox, including 115 ESR; background.js
// only calls `importScripts` when it exists, and the manifest lists the
// background modules first so the guard is a no-op there.
const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const BASE_PATH = path.join(ROOT, "extension", "manifest.base.json");
const CHROME_MANIFEST_PATH = path.join(ROOT, "extension", "manifest.json");
const DEFAULT_GECKO_ID = "prairierun@example.com";
// storage.session (with in-memory fallback in compat.js) needs Firefox 115+;
// the scripts-array background below works back to well before that.
const FIREFOX_MIN_VERSION = "115.0";
// Background page load order: the compat shim first, then OAuth config and
// auth helpers, then the deadline model, registry, net/parse layer, source
// adapters, stores, and outputs, then the calendar module, the sync
// orchestrator stub, and finally the scanner that depends on all of them.
const FIREFOX_BACKGROUND_SCRIPTS = ["compat.js", "oauth-config.js", "auth-utils.js", "deadline-model.js", "source-registry.js", "net.js", "parse-host.js", "prairielearn-adapter.js", "identity-resolver.js", "source-prairielearn.js", "source-canvas.js", "source-gradescope.js", "source-prairietest.js", "source-courseweb.js", "ics-parse.js", "ics-writer.js", "deadline-store.js", "outputs.js", "relay-push.js", "feed-auth.js", "calendar.js", "sync-orchestrator.js", "background.js"];

function parseArgs(argv) {
  const args = { target: null, out: "dist-firefox", geckoId: DEFAULT_GECKO_ID, check: false };
  for (const arg of argv) {
    if (arg.startsWith("--target=")) args.target = arg.slice("--target=".length);
    else if (arg.startsWith("--out=")) args.out = arg.slice("--out=".length);
    else if (arg.startsWith("--gecko-id=")) args.geckoId = arg.slice("--gecko-id=".length);
    else if (arg === "--check") args.check = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!["chrome", "firefox"].includes(args.target)) {
    throw new Error("Pass --target=chrome or --target=firefox.");
  }
  return args;
}

function readBase() {
  return JSON.parse(fs.readFileSync(BASE_PATH, "utf8"));
}

// Windows checkouts with core.autocrlf store CRLF on disk; normalize so
// --check passes regardless of the developer's line-ending setting.
function readNormalized(filePath) {
  return fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
}

function serialize(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function buildChromeManifest() {
  return readBase();
}

function buildFirefoxManifest(geckoId) {
  const manifest = readBase();
  manifest.background = { scripts: [...FIREFOX_BACKGROUND_SCRIPTS] };
  // Firefox has no chrome.offscreen; drop it from permissions.
  if (Array.isArray(manifest.permissions)) {
    manifest.permissions = manifest.permissions.filter((entry) => entry !== "offscreen");
  }
  // Firefox 115 ESR rejects optional_host_permissions in some contexts, and
  // Firefox MV3 host permissions are user-grantable anyway. Move optional
  // hosts into host_permissions for Firefox.
  if (Array.isArray(manifest.optional_host_permissions)) {
    const merged = [...(manifest.host_permissions || [])];
    for (const entry of manifest.optional_host_permissions) {
      if (!merged.includes(entry)) merged.push(entry);
    }
    manifest.host_permissions = merged;
    delete manifest.optional_host_permissions;
  }
  manifest.browser_specific_settings = {
    gecko: { id: geckoId, strict_min_version: FIREFOX_MIN_VERSION },
  };
  return manifest;
}

// Files shipped in the Firefox distribution directory. Everything the
// extension needs at runtime, minus the manifest source file itself.
const DIST_COPY_EXTENSIONS = new Set([".js", ".css", ".html"]);

function buildFirefoxDist(outDir, geckoId) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  for (const entry of fs.readdirSync(path.join(ROOT, "extension"))) {
    if (entry === "manifest.base.json" || entry === "manifest.json") continue;
    if (!DIST_COPY_EXTENSIONS.has(path.extname(entry))) continue;
    fs.copyFileSync(path.join(ROOT, "extension", entry), path.join(outDir, entry));
  }
  const manifestPath = path.join(outDir, "manifest.json");
  fs.writeFileSync(manifestPath, serialize(buildFirefoxManifest(geckoId)));
  return manifestPath;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.target === "chrome") {
    const text = serialize(buildChromeManifest());
    if (args.check) {
      const current = readNormalized(CHROME_MANIFEST_PATH);
      if (current !== text) {
        console.error("extension/manifest.json is stale. Run: node build-manifest.js --target=chrome");
        process.exitCode = 1;
        return;
      }
      console.log("chrome manifest ok");
      return;
    }
    fs.writeFileSync(CHROME_MANIFEST_PATH, text);
    console.log(`wrote ${path.relative(ROOT, CHROME_MANIFEST_PATH)}`);
    return;
  }
  const outDir = path.isAbsolute(args.out) ? args.out : path.join(ROOT, args.out);
  if (args.check) {
    const manifestPath = path.join(outDir, "manifest.json");
    const expected = serialize(buildFirefoxManifest(args.geckoId));
    if (!fs.existsSync(manifestPath) || readNormalized(manifestPath) !== expected) {
      console.error(`${path.relative(ROOT, manifestPath)} is stale. Run: node build-manifest.js --target=firefox`);
      process.exitCode = 1;
      return;
    }
    console.log("firefox manifest ok");
    return;
  }
  const manifestPath = buildFirefoxDist(outDir, args.geckoId);
  console.log(`wrote ${path.relative(ROOT, outDir)} (gecko id ${args.geckoId})`);
  void manifestPath;
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
