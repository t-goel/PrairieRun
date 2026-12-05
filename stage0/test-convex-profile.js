// Unit tests for convex/profile.ts: sanitization, getProfile, saveProfile, syncProfile.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");

const { stripTypeScriptTypes } = require("module");

const ROOT = path.join(__dirname, "..");

function loadConvexProfile() {
  const file = path.join(ROOT, "convex", "profile.ts");
  const code = fs.readFileSync(file, "utf8");

  const stripped = typeof stripTypeScriptTypes === "function"
    ? stripTypeScriptTypes(code, { mode: "strip" })
    : code
        .replace(/new Set<string>\(/g, "new Set(")
        .replace(/:\s*Record<[^>]+>/g, "")
        .replace(/:\s*string\[\]/g, "")
        .replace(/:\s*\{[^}]+\}/gs, "")
        .replace(/\b(raw|userId|stateJson|updatedAt|max|rawJson|key|value|entry|item|id)\s*:\s*(?:string|number|boolean|any)\b/g, "$1")
        .replace(/(\w+)\?\s*:/g, "$1:");

  const cleanCode = stripped
    .replace(/^import\s+.*$/gm, "// $&")
    .replace(/export\s+const\s+/g, "const ")
    .replace(/export\s+function\s+/g, "function ")
    .replace(/export\s+async\s+function\s+/g, "async function ");

  const scope = {
    Set,
    Object,
    Array,
    JSON,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Error,
    mutation: (def) => def,
    query: (def) => def,
    v: { string: () => ({}), number: () => ({}), boolean: () => ({}), optional: (x) => x },
    getAuthUserId: async () => null,
  };

  const fn = new Function(
    "scope",
    `with(scope) {
      ${cleanCode}
      return {
        sanitizeProfileState,
        handleGetProfile,
        handleSaveProfile,
        handleSyncProfile,
      };
    }`
  );
  return fn(scope);
}

const {
  sanitizeProfileState,
  handleGetProfile,
  handleSaveProfile,
  handleSyncProfile,
} = loadConvexProfile();

function makeMockCtx() {
  const rows = [];
  let seq = 1;
  return {
    rows,
    db: {
      query: (tableName) => {
        assert.equal(tableName, "userProfiles");
        return {
          withIndex: (_indexName, builder) => {
            let field = "";
            let val = "";
            builder({
              eq: (f, v) => {
                field = f;
                val = v;
              },
            });
            return {
              first: async () => rows.find((r) => r[field] === val) || null,
            };
          },
        };
      },
      insert: async (tableName, record) => {
        assert.equal(tableName, "userProfiles");
        const doc = { _id: `doc_${seq++}`, ...record };
        rows.push(doc);
        return doc._id;
      },
      patch: async (id, patch) => {
        const doc = rows.find((r) => r._id === id);
        if (!doc) throw new Error("Missing doc");
        Object.assign(doc, patch);
      },
    },
  };
}

test("sanitizeProfileState strips tokens/secrets while preserving portable config and cache", () => {
  const dirty = {
    settings: {
      completionThreshold: 95,
      notificationLeadMinutes: 240,
      sources: {
        prairielearn: { enabled: true },
        canvas: { enabled: true, plannerApi: true },
        gradescope: { enabled: true },
      },
      courseWebsites: ["https://courses.grainger.illinois.edu/cs425/fa2026/assignments.html"],
      keywordFilters: ["hw4"],
      relay: { enabled: true, feedId: "feed-123", relayUrl: "https://prairierun-feed.vercel.app", authAccount: "google" },
      secretToken: "must-strip",
    },
    canvasFeedUrl: "https://canvas.illinois.edu/feeds/calendars/user_abc.ics",
    relayPublishKey: "must-strip-secret",
    prairierunCalendarToken: "must-strip-oauth",
    keywordFilters: ["hw4", "HW4"],
    hiddenFromCalendar: ["gs:1:2"],
    removedDeadlines: ["pl:1:assessment:3"],
    deadlines: [{ id: "gs:1:2", title: "HW4" }],
    courseLinks: { CS425: { gradescope: ["gradescope:1"], confirmed: true } },
    courses: [{ id: "1", source: "prairielearn", courseCode: "CS 425" }],
    relayStatus: { url: "https://blob.test/feeds/feed-123.ics", feedId: "feed-123", count: 5 },
    courseFeeds: { "CS 425": "https://blob.test/feeds/feed-123-cs425.ics" },
  };

  const clean = sanitizeProfileState(dirty);
  assert.equal(clean.settings.secretToken, undefined);
  assert.equal(clean.relayPublishKey, undefined);
  assert.equal(clean.prairierunCalendarToken, undefined);
  assert.equal(clean.canvasFeedUrl, "https://canvas.illinois.edu/feeds/calendars/user_abc.ics");
  assert.deepEqual(clean.settings.courseWebsites, ["https://courses.grainger.illinois.edu/cs425/fa2026/assignments.html"]);
  assert.deepEqual(clean.keywordFilters, ["hw4", "HW4"]);
  assert.equal(clean.deadlines.length, 1);
  assert.equal(clean.courses.length, 1);
});

test("handleSyncProfile pushes from populated PC and pulls on fresh laptop", async () => {
  const ctx = makeMockCtx();

  // 1. Fresh install with no customizations hits empty remote -> noop
  const noop = await handleSyncProfile(ctx, "user_1", {
    localStateJson: JSON.stringify({ settings: {} }),
    localHasCustomizations: false,
    lastSyncedAt: 0,
  });
  assert.equal(noop.action, "noop");

  // 2. Populated PC pushes settings + websites + canvasFeedUrl + cached deadlines
  const pcState = {
    settings: {
      sources: { prairielearn: { enabled: true }, canvas: { enabled: true, plannerApi: true }, gradescope: { enabled: true }, prairietest: { enabled: true }, courseweb: { enabled: true } },
      courseWebsites: ["https://courses.grainger.illinois.edu/cs425/fa2026/assignments.html"],
    },
    canvasFeedUrl: "https://canvas.illinois.edu/feeds/calendars/user_xyz.ics",
    keywordFilters: ["optional"],
    deadlines: [{ id: "pl:1:assessment:1", title: "MP1" }],
    courseLinks: { CS425: { prairielearn: ["prairielearn:1"] } },
  };
  const pushed = await handleSyncProfile(ctx, "user_1", {
    localStateJson: JSON.stringify(pcState),
    localHasCustomizations: true,
    lastSyncedAt: 0,
  });
  assert.equal(pushed.action, "pushed");
  assert.ok(pushed.updatedAt > 0);

  // 3. Brand new laptop signs in -> pulls everything
  const pulled = await handleSyncProfile(ctx, "user_1", {
    localStateJson: JSON.stringify({ settings: {} }),
    localHasCustomizations: false,
    lastSyncedAt: 0,
  });
  assert.equal(pulled.action, "pulled");
  assert.equal(pulled.state.canvasFeedUrl, "https://canvas.illinois.edu/feeds/calendars/user_xyz.ics");
  assert.equal(pulled.state.settings.sources.gradescope.enabled, true);
  assert.deepEqual(pulled.state.keywordFilters, ["optional"]);
  assert.equal(pulled.state.deadlines[0].title, "MP1");
});

test("handleSaveProfile rejects stale writes when remote is newer", async () => {
  const ctx = makeMockCtx();
  const first = await handleSaveProfile(ctx, "user_1", JSON.stringify({ keywordFilters: ["new"] }), 2000);
  assert.equal(first.ok, true);

  const stale = await handleSaveProfile(ctx, "user_1", JSON.stringify({ keywordFilters: ["old"] }), 1000);
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, true);

  const loaded = await handleGetProfile(ctx, "user_1");
  assert.deepEqual(loaded.state.keywordFilters, ["new"]);
});
