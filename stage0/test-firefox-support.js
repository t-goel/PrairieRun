// Firefox-support regression tests: the compat shim behaves identically
// under the Firefox `browser.*` promise namespace and the Chrome/Brave
// `chrome.*` MV3 promise namespace, session tokens never touch local
// storage, and the generated manifests stay in sync with the base manifest.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const COMPAT_PATH = path.join(ROOT, "extension", "compat.js");
const BASE_MANIFEST_PATH = path.join(ROOT, "extension", "manifest.base.json");
const CHROME_MANIFEST_PATH = path.join(ROOT, "extension", "manifest.json");

function makeLocalStore() {
  const data = {};
  return {
    data,
    get: (keys) => Promise.resolve(
      Array.isArray(keys)
        ? Object.fromEntries(keys.map((key) => [key, data[key]]))
        : { [keys]: data[keys] },
    ),
    set: (items) => { Object.assign(data, items); return Promise.resolve(); },
    clear: () => { for (const key of Object.keys(data)) delete data[key]; return Promise.resolve(); },
  };
}

function runCompatWith(extObject, { exposeAs = "browser", userAgent = "", authHost = false } = {}) {
  const sandbox = { console };
  sandbox[exposeAs] = extObject;
  sandbox.navigator = { userAgent };
  sandbox.globalThis = sandbox;
  if (authHost) sandbox.__PRAIRIERUN_AUTH_HOST = true;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(COMPAT_PATH, "utf8"), sandbox, { filename: "compat.js" });
  return sandbox.PrairieRunExt;
}

function firefoxNamespace({ session = true } = {}) {
  const local = makeLocalStore();
  const sessionStore = makeLocalStore();
  return {
    local,
    sessionStore,
    storage: { local, ...(session ? { session: sessionStore } : {}), onChanged: { addListener: () => undefined } },
    tabs: {
      create: (options) => Promise.resolve({ id: 7, ...options }),
      remove: () => Promise.resolve(),
      query: () => Promise.resolve([{ id: 1, url: "https://us.prairielearn.com/" }]),
      get: (tabId) => Promise.resolve({ id: tabId, status: "complete" }),
      sendMessage: (tabId, message) => Promise.resolve({ ok: true, tabId, message }),
      onUpdated: { addListener: () => undefined, removeListener: () => undefined },
    },
    runtime: { sendMessage: (message) => Promise.resolve({ ok: true, message }), onMessage: { addListener: () => undefined } },
    identity: {
      getRedirectURL: (sub) => `https://mock-id.extensions.allizom.org/${sub || ""}`,
      launchWebAuthFlow: () => Promise.resolve("https://mock-id.extensions.allizom.org/oauth2#access_token=tok&expires_in=3600"),
    },
  };
}

test("compat shim works under the Firefox browser.* namespace", async () => {
  const ns = firefoxNamespace();
  const ext = runCompatWith(ns, { exposeAs: "browser", userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0" });
  assert.equal(ext.isFirefox, true);
  await ext.storageLocalSet({ a: 1 });
  assert.deepEqual(await ext.storageLocalGet("a"), { a: 1 });
  assert.deepEqual(await ext.tabsQuery({}), [{ id: 1, url: "https://us.prairielearn.com/" }]);
  assert.deepEqual((await ext.tabsSendMessage(1, { type: "PING" })).ok, true);
  assert.deepEqual((await ext.runtimeSendMessage({ type: "PING" })).ok, true);
  // `.catch` chaining (the call sites this shim protects) must not throw.
  await ext.tabsRemove(9).catch(() => undefined);
  await ext.storageLocalClear();
  assert.deepEqual(await ext.storageLocalGet("a"), { a: undefined });
  assert.match(ext.identityGetRedirectURL("oauth2"), /allizom\.org/);
});

test("compat shim works under the Chrome chrome.* namespace", async () => {
  const ns = firefoxNamespace();
  const ext = runCompatWith(ns, { exposeAs: "chrome", userAgent: "Mozilla/5.0 Chrome/120.0" });
  assert.equal(ext.isFirefox, false);
  await ext.storageLocalSet({ b: 2 });
  assert.deepEqual(await ext.storageLocalGet(["b"]), { b: 2 });
  assert.deepEqual((await ext.tabsCreate({ url: "https://example.com", active: false })).id, 7);
  assert.deepEqual((await ext.tabsGet(3)).status, "complete");
});

test("Brave-like user agents do not select Firefox OAuth behavior", () => {
  const ns = firefoxNamespace();
  const ext = runCompatWith(ns, { exposeAs: "browser", userAgent: "Mozilla/5.0 Chrome/120.0 Safari/537.36" });
  assert.equal(ext.isFirefox, false);
});

test("compat serializes identity.launchWebAuthFlow calls within one context", async () => {
  const order = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let active = 0;
  let maxActive = 0;
  const ns = firefoxNamespace();
  ns.identity.launchWebAuthFlow = async (details) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push(`start:${details.url}`);
    if (details.url === "first") await firstGate;
    active -= 1;
    order.push(`end:${details.url}`);
    return `done:${details.url}`;
  };
  const ext = runCompatWith(ns, { exposeAs: "chrome", userAgent: "Mozilla/5.0 Chrome/120.0", authHost: true });

  const first = ext.identityLaunchWebAuthFlow({ url: "first", interactive: true });
  const second = ext.identityLaunchWebAuthFlow({ url: "second", interactive: true });
  await new Promise((resolve) => setImmediate(resolve));
  // Only the first flow has launched; the second waits for it to settle.
  assert.equal(active, 1);
  assert.deepEqual([...order], ["start:first"]);

  releaseFirst();
  assert.equal(await first, "done:first");
  assert.equal(await second, "done:second");
  assert.equal(maxActive, 1);
  assert.deepEqual([...order], ["start:first", "end:first", "start:second", "end:second"]);
});

test("page-context identityLaunchWebAuthFlow proxies to the background auth host", async () => {
  const seen = [];
  const ns = firefoxNamespace();
  ns.identity.launchWebAuthFlow = async () => {
    throw new Error("page must not call identity.launchWebAuthFlow directly");
  };
  ns.runtime.sendMessage = async (message) => {
    seen.push(message);
    assert.equal(message.type, "PRAIRIERUN_LAUNCH_WEB_AUTH_FLOW");
    return { ok: true, responseUrl: "https://ext.chromiumapp.org/oauth2#access_token=tok" };
  };
  const ext = runCompatWith(ns, { exposeAs: "chrome", userAgent: "Mozilla/5.0 Chrome/120.0", authHost: false });
  const url = await ext.identityLaunchWebAuthFlow({ url: "https://accounts.google.com/o/oauth2/v2/auth", interactive: true });
  assert.match(url, /access_token=tok/);
  assert.equal(seen.length, 1);
});

test("permissions helpers normalize bare origins to match patterns", async () => {
  const seen = { contains: null, request: null };
  const ns = firefoxNamespace();
  ns.permissions = {
    contains: (details) => {
      seen.contains = details;
      return Promise.resolve(true);
    },
    request: (details) => {
      seen.request = details;
      return Promise.resolve(true);
    },
  };
  const ext = runCompatWith(ns, { exposeAs: "chrome", userAgent: "Mozilla/5.0 Chrome/120.0" });
  // Spread into host-realm arrays: vm sandbox arrays trip deepStrictEqual.
  assert.deepEqual([...ext.toHostPermissionPatterns(["https://www.gradescope.com"])], ["https://www.gradescope.com/*"]);
  assert.deepEqual([...ext.toHostPermissionPatterns(["https://us.prairietest.com/"])], ["https://us.prairietest.com/*"]);
  assert.deepEqual([...ext.toHostPermissionPatterns(["https://www.gradescope.com/*"])], ["https://www.gradescope.com/*"]);
  assert.deepEqual([...ext.toHostPermissionPatterns(["https://*.illinois.edu/*"])], ["https://*.illinois.edu/*"]);
  assert.equal(await ext.permissionsContains(["https://www.gradescope.com"]), true);
  assert.deepEqual({ ...seen.contains, origins: [...seen.contains.origins] }, { origins: ["https://www.gradescope.com/*"] });
  assert.equal(await ext.permissionsRequest(["https://us.prairietest.com"]), true);
  assert.deepEqual({ ...seen.request, origins: [...seen.request.origins] }, { origins: ["https://us.prairietest.com/*"] });
});

test("session tokens fall back to memory and never touch local storage", async () => {
  const ns = firefoxNamespace({ session: false });
  const ext = runCompatWith(ns, { exposeAs: "browser", userAgent: "Firefox/121.0" });
  const expiresAt = Date.now() + 3600_000;
  await ext.setSessionValue("tok", { accessToken: "secret", expiresAt });
  assert.deepEqual(await ext.getSessionValue("tok"), { accessToken: "secret", expiresAt });
  assert.deepEqual(ns.local.data, {});
  await ext.clearSessionValues();
  assert.equal(await ext.getSessionValue("tok"), undefined);
});

test("session tokens prefer storage.session when available", async () => {
  const ns = firefoxNamespace({ session: true });
  const ext = runCompatWith(ns, { exposeAs: "browser", userAgent: "Firefox/121.0" });
  await ext.setSessionValue("tok", { accessToken: "abc", expiresAt: 123 });
  assert.deepEqual(ns.sessionStore.data, { tok: { accessToken: "abc", expiresAt: 123 } });
  assert.deepEqual(ns.local.data, {});
  await ext.clearSessionValues();
  assert.deepEqual(ns.sessionStore.data, {});
});

test("background loads without importScripts when modules are preloaded (Firefox scripts array)", () => {
  const sandbox = { console, PrairieRunCalendar: { exportAssignments: async () => [] } };
  const calls = [];
  const local = makeLocalStore();
  sandbox.PrairieRunExt = {
    isFirefox: true,
    storageLocalGet: () => Promise.resolve({}),
    storageLocalSet: () => Promise.resolve(),
    addRuntimeMessageListener: () => calls.push("runtime-listener"),
    addStorageChangedListener: () => calls.push("storage-listener"),
  };
  void local;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "extension", "background.js"), "utf8"), sandbox, { filename: "background.js" });
  assert.deepEqual(calls, ["runtime-listener", "storage-listener"]);
});

test("chrome manifest matches the base manifest", () => {
  execFileSync(process.execPath, [path.join(ROOT, "build-manifest.js"), "--target=chrome", "--check"], { stdio: "pipe" });
  const base = JSON.parse(fs.readFileSync(BASE_MANIFEST_PATH, "utf8"));
  const chrome = JSON.parse(fs.readFileSync(CHROME_MANIFEST_PATH, "utf8"));
  assert.deepEqual(chrome, base);
});

test("firefox manifest swaps in a scripts-array background and the gecko identity block", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "prairierun-firefox-"));
  try {
    execFileSync(process.execPath, [path.join(ROOT, "build-manifest.js"), "--target=firefox", `--out=${outDir}`], { stdio: "pipe" });
    const base = JSON.parse(fs.readFileSync(BASE_MANIFEST_PATH, "utf8"));
    const firefox = JSON.parse(fs.readFileSync(path.join(outDir, "manifest.json"), "utf8"));
    const { browser_specific_settings, background, permissions, host_permissions, ...rest } = firefox;
    const { background: _baseBackground, permissions: _basePermissions, host_permissions: _baseHosts, optional_host_permissions: _baseOptional, ...baseRest } = base;
    void _baseBackground;
    void _basePermissions;
    void _baseHosts;
    void _baseOptional;
    assert.deepEqual(rest, baseRest);
    // Firefox has no chrome.offscreen; the permission is dropped.
    assert.deepEqual(permissions, (base.permissions || []).filter((entry) => entry !== "offscreen"));
    // Optional hosts are merged into host_permissions for Firefox 115 ESR.
    const expectedHosts = [...(base.host_permissions || [])];
    for (const entry of base.optional_host_permissions || []) {
      if (!expectedHosts.includes(entry)) expectedHosts.push(entry);
    }
    assert.deepEqual(host_permissions, expectedHosts);
    assert.ok(!("optional_host_permissions" in firefox), "Firefox has no optional_host_permissions");
    // scripts array (not service_worker: Firefox only enables that on 121+)
    // with the full PR-1 scaffold load order.
    assert.deepEqual(background, { scripts: ["compat.js", "oauth-config.js", "auth-utils.js", "deadline-model.js", "source-registry.js", "net.js", "parse-host.js", "prairielearn-adapter.js", "identity-resolver.js", "source-prairielearn.js", "source-canvas.js", "source-gradescope.js", "source-prairietest.js", "source-courseweb.js", "ics-parse.js", "ics-writer.js", "deadline-store.js", "outputs.js", "relay-push.js", "feed-auth.js", "calendar.js", "sync-orchestrator.js", "background.js"] });
    assert.equal(browser_specific_settings.gecko.strict_min_version, "115.0");
    assert.match(browser_specific_settings.gecko.id, /@/);
    for (const file of ["compat.js", "oauth-config.js", "auth-utils.js", "deadline-model.js", "source-registry.js", "calendar.js", "background.js", "content.js", "home-panel.js", "options-dashboard.js", "options.html"]) {
      assert.ok(fs.existsSync(path.join(outDir, file)), `dist ships ${file}`);
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("dashboard suppresses unconfigured Firefox Google OAuth client notices from status line", () => {
  const { isSuppressedSyncMessage, friendlySyncMessage } = require("../extension/options-dashboard.js");
  const firefoxNotice = "Firefox needs its own Google OAuth client. Add your Firefox client ID as `googleClientId` in PrairieRun settings (see extension/google-calendar-setup.md).";
  const wrappedNotice = "Could not check Google Calendar: Firefox needs its own Google OAuth client. Add your Firefox client ID as `googleClientId` in PrairieRun settings (see extension/google-calendar-setup.md).";
  const directSyncNotice = "Google direct sync needs the Firefox client ID. This is optional — the Calendar feed card works without it.";

  assert.equal(isSuppressedSyncMessage(firefoxNotice), true);
  assert.equal(isSuppressedSyncMessage(wrappedNotice), true);
  assert.equal(isSuppressedSyncMessage(directSyncNotice), true);
  assert.equal(friendlySyncMessage(directSyncNotice), "");

  assert.equal(isSuppressedSyncMessage("Scanning…"), false);
  // Direct Google Calendar sync is on again; those status strings stay visible.
  assert.equal(isSuppressedSyncMessage("Synchronizing Google Calendar…"), false);
  assert.equal(isSuppressedSyncMessage("Sync failed."), false);
});

test("calendar.js on Firefox uses firefoxClientId or configured Web clientId without blocking", async () => {
  const calls = [];
  let session;
  const local = {};
  const sandbox = {
    URL, URLSearchParams, TextEncoder, structuredClone,
    crypto: require("node:crypto").webcrypto,
    setTimeout: (fn) => { fn(); },
    console: { log: () => {} },
    PrairieRunOAuthConfig: { clientId: "shared-web-client.apps.googleusercontent.com" },
    PrairieRunAuthUtils: require("../extension/auth-utils.js"),
    PrairieRunExt: {
      isFirefox: true,
      getSessionValue: async () => session,
      setSessionValue: async (_k, v) => { session = v; },
      removeSessionValue: async () => { session = undefined; },
      clearSessionValues: async () => { session = undefined; },
      storageLocalGet: async () => structuredClone(local),
      storageLocalSet: async (v) => Object.assign(local, structuredClone(v)),
      identityGetRedirectURL: () => "https://mock-ff.extensions.allizom.org/oauth2",
      identityLaunchWebAuthFlow: async (details) => {
        calls.push(details);
        return "https://mock-ff.extensions.allizom.org/oauth2#access_token=ff_tok&expires_in=3600";
      },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "extension", "calendar.js"), "utf8"), sandbox, { filename: "calendar.js" });

  const status = await sandbox.PrairieRunCalendar.connect();
  assert.equal(status.connected, true);
  assert.equal(new URL(calls[0].url).searchParams.get("client_id"), "shared-web-client.apps.googleusercontent.com");

  await sandbox.PrairieRunCalendar.disconnectGoogleCalendar();
  sandbox.PrairieRunOAuthConfig.firefoxClientId = "explicit-ff-client.apps.googleusercontent.com";
  await sandbox.PrairieRunCalendar.connect();
  assert.equal(new URL(calls[1].url).searchParams.get("client_id"), "explicit-ff-client.apps.googleusercontent.com");
});
