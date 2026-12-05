// Unit tests for extension/feed-auth.js: Convex Auth Google flow,
// anonymous feed migration, second-device hydration, outage handling, and sign-out.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const EXT_PATH = path.join(__dirname, "..", "extension");

function installMockExt() {
  const store = new Map();
  const sessionStore = new Map();

  globalThis.PrairieRunExt = {
    runtime: { id: "test-prairierun-ext" },
    storageLocalGet: async (keys) => {
      const wanted = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of wanted) {
        if (store.has(key)) out[key] = store.get(key);
      }
      return out;
    },
    storageLocalSet: async (items) => {
      for (const [key, value] of Object.entries(items || {})) {
        store.set(key, value);
      }
    },
    identityGetRedirectURL: (path = "") => {
      return `https://test-prairierun-ext.chromiumapp.org/${path}`;
    },
    identityLaunchWebAuthFlow: async ({ url, interactive }) => {
      assert.ok(url);
      assert.ok(interactive);
      // Simulate successful Google OAuth redirect back to extension with a verification code
      return "https://test-prairierun-ext.chromiumapp.org/convex?code=mock_auth_code_12345";
    },
    getSessionValue: async (key) => sessionStore.get(key) || null,
    setSessionValue: async (key, val) => sessionStore.set(key, val),
    removeSessionValue: async (key) => sessionStore.delete(key),
  };

  if (globalThis.PrairieRunFeedAuth) globalThis.PrairieRunFeedAuth.clearOutage();
  return { store, sessionStore };
}

// Load extension/feed-auth.js
require(path.join(EXT_PATH, "feed-auth.js"));
const feedAuth = globalThis.PrairieRunFeedAuth;

test("resolveConvexUrls parses site and cloud URLs correctly", () => {
  const fromSite = feedAuth.resolveConvexUrls("https://my-app.convex.site");
  assert.equal(fromSite.siteUrl, "https://my-app.convex.site");
  assert.equal(fromSite.cloudUrl, "https://my-app.convex.cloud");

  const fromCloud = feedAuth.resolveConvexUrls("https://my-app.convex.cloud/");
  assert.equal(fromCloud.siteUrl, "https://my-app.convex.site");
  assert.equal(fromCloud.cloudUrl, "https://my-app.convex.cloud");

  const fallback = feedAuth.resolveConvexUrls("");
  assert.equal(fallback.siteUrl, feedAuth.DEFAULT_CONVEX_SITE_URL);
  assert.equal(fallback.cloudUrl, feedAuth.DEFAULT_CONVEX_CLOUD_URL);
});

test("authenticateAndHydrate migrates existing anonymous feed on first sign-in", async () => {
  const env = installMockExt();

  // Populate local storage with existing anonymous feed
  const legacyFeedId = "feed-anonymous12345";
  const legacyKey = "hmac_key_legacy_secret";
  env.store.set("prairierunSettings", {
    relay: { enabled: true, feedId: legacyFeedId, relayUrl: "https://prairierun-feed.vercel.app" },
  });
  env.store.set("prairierunSecrets", {
    relayPublishKey: legacyKey,
  });

  const mutationCalls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body || "{}");
    if (url.includes("/api/action") && body.path === "auth:signIn") {
      if (body.args.provider === "google") {
        // Leg 1: start the flow. Must carry our extension redirect URL.
        assert.equal(body.args.params.redirectTo, "https://test-prairierun-ext.chromiumapp.org/convex");
        return {
          ok: true,
          json: async () => ({
            status: "success",
            value: {
              redirect: "https://admired-wildebeest-287.convex.site/api/auth/signin/google?code=verifier_abc&redirectTo=https%3A%2F%2Ftest-prairierun-ext.chromiumapp.org%2Fconvex",
              verifier: "verifier_abc",
            },
          }),
        };
      }
      // Leg 3: exchange code + verifier. No provider on this call.
      assert.equal(body.args.provider, undefined);
      assert.equal(body.args.params.code, "mock_auth_code_12345");
      assert.equal(body.args.verifier, "verifier_abc");
      return {
        ok: true,
        json: async () => ({ status: "success", value: { tokens: { token: "jwt_token_user_1" } } }),
      };
    }
    if (url.includes("/api/mutation")) {
      mutationCalls.push({ path: body.path, args: body.args, auth: init.headers.Authorization });
      if (body.path === "feeds:linkLegacyFeed") {
        return {
          ok: true,
          json: async () => ({
            status: "success",
            value: { feedId: body.args.legacyFeedId, key: body.args.legacyKey, migrated: true },
          }),
        };
      }
      if (body.path === "profile:syncProfile") {
        return {
          ok: true,
          json: async () => ({
            status: "success",
            value: { action: "noop", updatedAt: 1000 },
          }),
        };
      }
    }
    throw new Error(`Unexpected fetch to ${url}`);
  };

  const result = await feedAuth.authenticateAndHydrate();
  assert.equal(result.ok, true);
  assert.equal(result.feedId, legacyFeedId);
  assert.equal(result.key, legacyKey);
  assert.equal(result.migrated, true);

  // Verifies linkLegacyFeed was invoked
  const linkCalls = mutationCalls.filter((c) => c.path === "feeds:linkLegacyFeed");
  assert.equal(linkCalls.length, 1);
  assert.equal(linkCalls[0].args.legacyFeedId, legacyFeedId);
  assert.equal(linkCalls[0].auth, "Bearer jwt_token_user_1");

  // Verifies local storage hydration
  const updatedSettings = env.store.get("prairierunSettings");
  assert.equal(updatedSettings.relay.feedId, legacyFeedId);
  assert.equal(updatedSettings.relay.authAccount, "google");
  assert.equal(updatedSettings.relay.enabled, true);

  const updatedSecrets = env.store.get("prairierunSecrets");
  assert.equal(updatedSecrets.relayPublishKey, legacyKey);

  // Verifies JWT token is stored only in session, NEVER in local storage
  assert.equal(env.sessionStore.get("prairierunFeedAuthToken"), "jwt_token_user_1");
  assert.equal(env.store.get("prairierunFeedAuthToken"), undefined);
});

test("authenticateAndHydrate invokes getOrCreateFeed on a second device without anonymous feed", async () => {
  const env = installMockExt();

  // Fresh device: no pre-existing feed
  const mutationCalls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body || "{}");
    if (url.includes("/api/action") && body.path === "auth:signIn") {
      if (body.args.provider === "google") {
        return {
          ok: true,
          json: async () => ({
            status: "success",
            value: {
              redirect: "https://admired-wildebeest-287.convex.site/api/auth/signin/google?code=verifier_def",
              verifier: "verifier_def",
            },
          }),
        };
      }
      assert.equal(body.args.provider, undefined);
      assert.equal(body.args.verifier, "verifier_def");
      return {
        ok: true,
        json: async () => ({ status: "success", value: { tokens: { token: "jwt_token_user_2" } } }),
      };
    }
    if (url.includes("/api/mutation") && body.path === "feeds:getOrCreateFeed") {
      mutationCalls.push({ path: body.path, args: body.args });
      return {
        ok: true,
        json: async () => ({
          status: "success",
          value: { feedId: "feed-from-convex-acct", key: "derived_feed_key_123" },
        }),
      };
    }
    throw new Error(`Unexpected fetch to ${url}`);
  };

  const result = await feedAuth.authenticateAndHydrate();
  assert.equal(result.ok, true);
  assert.equal(result.feedId, "feed-from-convex-acct");
  assert.equal(result.key, "derived_feed_key_123");

  // Verifies getOrCreateFeed was called
  assert.equal(mutationCalls.length, 1);
  assert.equal(mutationCalls[0].path, "feeds:getOrCreateFeed");

  // Verifies local storage now shares the same feedId and key
  const updatedSettings = env.store.get("prairierunSettings");
  assert.equal(updatedSettings.relay.feedId, "feed-from-convex-acct");
  assert.equal(updatedSettings.relay.authAccount, "google");

  const updatedSecrets = env.store.get("prairierunSecrets");
  assert.equal(updatedSecrets.relayPublishKey, "derived_feed_key_123");
});

test("signInWithGoogle surfaces a short human error when Convex returns 500", async () => {
  installMockExt();
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      status: "error",
      errorMessage: "[Request ID: a242d31c61a2be00] Server Error",
    }),
  });
  await assert.rejects(
    () => feedAuth.signInWithGoogle(),
    (err) => {
      assert.equal(
        err.message,
        "Could not start Google sign-in. Try again in a minute."
      );
      return true;
    }
  );
});

test("signInWithGoogle fails clearly when auth:signIn returns no verifier (broken backend config)", async () => {
  installMockExt();
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ status: "success", value: { redirect: "https://x/?code=y" } }),
  });
  await assert.rejects(
    () => feedAuth.signInWithGoogle(),
    /sign-in service is unavailable/
  );
});

test("signOut clears session token and removes authAccount tag", async () => {
  const env = installMockExt();
  env.store.set("prairierunSettings", {
    relay: { enabled: true, feedId: "feed-123", authAccount: "google" },
  });
  env.store.set("prairierunFeedAuth", { signedIn: true, authAccount: "google" });
  env.sessionStore.set("prairierunFeedAuthToken", "jwt_token_123");

  let signOutCalled = false;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body || "{}");
    if (body.path === "auth:signOut") {
      signOutCalled = true;
      assert.equal(init.headers.Authorization, "Bearer jwt_token_123");
      return { ok: true, json: async () => ({ status: "success" }) };
    }
    throw new Error(`Unexpected fetch to ${url}`);
  };

  const res = await feedAuth.signOut();
  assert.equal(res.ok, true);
  assert.equal(signOutCalled, true);

  // Verifies session token is wiped
  assert.equal(env.sessionStore.get("prairierunFeedAuthToken"), undefined);

  // Verifies authAccount is removed from relay settings
  const settings = env.store.get("prairierunSettings");
  assert.equal(settings.relay.authAccount, undefined);
  assert.equal(settings.relay.feedId, "feed-123"); // Keeps feedId

  // Auth status now reports not signed in
  const status = await feedAuth.getAuthStatus();
  assert.equal(status.signedIn, false);
});

test("signInWithGoogle maps Chrome's web-auth-busy error to a friendly message", async () => {
  installMockExt();
  // Chrome throws this when a web auth flow is already open in the extension.
  globalThis.PrairieRunExt.identityLaunchWebAuthFlow = async () => {
    throw new Error("Only one web auth flow is allowed at a time.");
  };
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body || "{}");
    if (url.includes("/api/action") && body.path === "auth:signIn" && body.args.provider === "google") {
      return {
        ok: true,
        json: async () => ({
          status: "success",
          value: {
            redirect: "https://admired-wildebeest-287.convex.site/api/auth/signin/google?code=verifier_busy",
            verifier: "verifier_busy",
          },
        }),
      };
    }
    throw new Error(`Unexpected fetch to ${url}`);
  };
  await assert.rejects(
    () => feedAuth.signInWithGoogle(),
    (err) => {
      assert.match(err.message, /Another Google sign-in is already open/i);
      assert.doesNotMatch(err.message, /only one web auth flow/i);
      return true;
    }
  );
});

test("classifyConvexFailure identifies a disabled deployment without leaking request IDs", () => {
  const outage = feedAuth.classifyConvexFailure(
    new Error("[Request ID: 1234] Server Error")
  );
  assert.equal(outage.outage, true);
  assert.equal(/Request ID/.test(outage.message), false);

  const network = feedAuth.classifyConvexFailure(new Error("Failed to fetch"));
  assert.equal(network.outage, true);

  const userError = feedAuth.classifyConvexFailure(new Error("Google sign-in was cancelled."));
  assert.equal(userError.outage, false);
});

test("safeConvexRequest never throws and publishes the outage state", async () => {
  installMockExt();
  const seen = [];
  const unsubscribe = feedAuth.subscribeToOutage((state) => seen.push(state));

  const result = await feedAuth.safeConvexRequest(() =>
    Promise.reject(new Error("[Request ID: 9] Server Error"))
  );

  assert.equal(result.ok, false);
  assert.equal(result.outage, true);
  assert.equal(feedAuth.getOutageState().active, true);
  assert.ok(seen.length > 0 && seen[seen.length - 1].active === true);

  unsubscribe();
  feedAuth.clearOutage();
  assert.equal(feedAuth.getOutageState().active, false);
});

test("refreshFeedCredentials preserves local feed credentials during a Convex outage", async () => {
  const env = installMockExt();
  env.sessionStore.set("prairierunFeedAuthToken", "session-token-123");
  env.store.set("prairierunSettings", {
    relay: {
      enabled: true,
      feedId: "feed-local-123",
      relayUrl: "https://prairierun-feed.vercel.app",
      authAccount: "google",
    },
  });
  env.store.set("prairierunSecrets", { relayPublishKey: "local-key-123" });

  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    text: async () => "[Request ID: abc] Server Error",
  });

  const result = await feedAuth.refreshFeedCredentials();
  assert.equal(result.ok, false);
  assert.equal(result.outage, true);
  assert.equal(result.degraded, true);
  assert.equal(feedAuth.getOutageState().active, true);

  // Degrade safely: the anonymous/signed-in feed already on disk stays usable.
  assert.equal(env.store.get("prairierunSettings").relay.feedId, "feed-local-123");
  assert.equal(env.store.get("prairierunSecrets").relayPublishKey, "local-key-123");
});

test("authenticateAndHydrate returns a degraded result instead of throwing when Convex is disabled", async () => {
  const env = installMockExt();
  env.store.set("prairierunSettings", {
    relay: { enabled: true, feedId: "feed-anon-123", relayUrl: "https://prairierun-feed.vercel.app" },
  });
  env.store.set("prairierunSecrets", { relayPublishKey: "anon-key-123" });

  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    text: async () => "You have exceeded the free plan limits, so your deployments have been disabled.",
  });

  const result = await feedAuth.authenticateAndHydrate();
  assert.equal(result.ok, false);
  assert.equal(result.outage, true);
  assert.equal(result.degraded, true);

  // The anonymous feed must not be replaced or partially rewritten.
  const settings = env.store.get("prairierunSettings");
  assert.equal(settings.relay.feedId, "feed-anon-123");
  assert.equal(settings.relay.authAccount, undefined);
  assert.equal(env.store.get("prairierunSecrets").relayPublishKey, "anon-key-123");
});

test("authenticateAndHydrate pulls saved profile state onto a fresh install", async () => {
  const env = installMockExt();
  const calls = [];

  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url, path: body.path, args: body.args });
    if (body.path === "auth:signIn" && body.args?.provider === "google") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: "success",
          value: { redirect: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test.apps.googleusercontent.com", verifier: "verif_1" },
        }),
      };
    }
    if (body.path === "auth:signIn" && body.args?.params?.code) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: "success", value: { tokens: { token: "jwt_profile_1" } } }),
      };
    }
    if (body.path === "feeds:getOrCreateFeed") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: "success", value: { feedId: "feed-synced-1", key: "pub-key-1" } }),
      };
    }
    if (body.path === "profile:syncProfile") {
      assert.equal(body.args.localHasCustomizations, false);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: "success",
          value: {
            action: "pulled",
            updatedAt: 5000,
            state: {
              settings: {
                completionThreshold: 90,
                notificationLeadMinutes: 120,
                sources: { prairielearn: { enabled: true }, canvas: { enabled: true }, courseweb: { enabled: true } },
                courseWebsites: ["https://courses.grainger.illinois.edu/cs425/fa2026/assignments"],
              },
              canvasFeedUrl: "https://canvas.illinois.edu/feeds/calendars/user_abc.ics",
              keywordFilters: ["quizlet", "practice"],
              hiddenFromCalendar: ["dl-hidden-1"],
              removedDeadlines: ["dl-removed-1"],
              assignmentLinks: { inst1: "assess1" },
              deadlines: [{ id: "dl-1", title: "MP1", source: "courseweb" }],
              courseLinks: { "CS 425": "https://courses.grainger.illinois.edu/cs425/fa2026" },
              courses: [{ id: "cs425", label: "CS 425" }],
              relayStatus: { url: "https://blob.vercel-storage.com/feed.ics", feedId: "feed-synced-1" },
              courseFeeds: { "CS 425": { url: "https://blob.vercel-storage.com/cs425.ics" } },
            },
          },
        }),
      };
    }
    throw new Error(`Unexpected fetch path: ${body.path}`);
  };

  const result = await feedAuth.authenticateAndHydrate();
  assert.equal(result.ok, true);
  assert.equal(result.profileAction, "pulled");
  assert.equal(env.store.get("prairierunSettings").completionThreshold, 90);
  assert.deepEqual(env.store.get("prairierunSettings").courseWebsites, ["https://courses.grainger.illinois.edu/cs425/fa2026/assignments"]);
  assert.equal(env.store.get("prairierunSecrets").canvasFeedUrl, "https://canvas.illinois.edu/feeds/calendars/user_abc.ics");
  assert.equal(env.store.get("prairierunSecrets").relayPublishKey, "pub-key-1");
  assert.deepEqual(env.store.get("prairierunKeywordFilters"), ["quizlet", "practice"]);
  assert.equal(env.store.get("prairierunDeadlines").length, 1);
  assert.equal(env.store.get("prairierunCourseLinks")["CS 425"], "https://courses.grainger.illinois.edu/cs425/fa2026");
  assert.equal(env.store.get("prairierunRelayStatus").url, "https://blob.vercel-storage.com/feed.ics");
  assert.equal(env.store.get("prairierunProfileSyncMeta").lastSyncedAt, 5000);
});

test("pushLocalProfile pushes changes when authenticated and skips when signed out", async () => {
  const env = installMockExt();
  const unauth = await feedAuth.pushLocalProfile();
  assert.equal(unauth.ok, false);
  assert.equal(unauth.skipped, "unauthenticated");

  env.sessionStore.set("prairierunFeedAuthToken", "jwt_push_1");
  env.store.set("prairierunSettings", { sources: { canvas: { enabled: true } }, completionThreshold: 95 });
  let savedArgs = null;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.path, "profile:saveProfile");
    savedArgs = body.args;
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: "success", value: { updatedAt: 9000 } }),
    };
  };

  const pushed = await feedAuth.pushLocalProfile();
  assert.equal(pushed.ok, true);
  assert.equal(pushed.action, "pushed");
  assert.equal(JSON.parse(savedArgs.stateJson).settings.sources.canvas.enabled, true);
  assert.equal(env.store.get("prairierunProfileSyncMeta").lastSyncedAt, 9000);
});

test("pullRemoteProfileIfNewer applies newer remote state and skips matching watermarks", async () => {
  const env = installMockExt();
  env.sessionStore.set("prairierunFeedAuthToken", "jwt_pull_1");
  env.store.set("prairierunProfileSyncMeta", { lastSyncedAt: 1000 });

  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.path, "profile:getProfile");
    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: "success",
        value: { updatedAt: 1000, state: { settings: { completionThreshold: 80 } } },
      }),
    };
  };
  const noop = await feedAuth.pullRemoteProfileIfNewer();
  assert.equal(noop.action, "noop");

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      status: "success",
      value: { updatedAt: 2500, state: { settings: { completionThreshold: 85 } } },
    }),
  });
  const pulled = await feedAuth.pullRemoteProfileIfNewer();
  assert.equal(pulled.action, "pulled");
  assert.equal(env.store.get("prairierunSettings").completionThreshold, 85);
  assert.equal(env.store.get("prairierunProfileSyncMeta").lastSyncedAt, 2500);
});
