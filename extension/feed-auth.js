// PrairieRun Convex Feed Auth: Multi-device feed identity client.
//
// Authenticates via Convex Auth (Google) and synchronizes feed identity
// across devices. All extension APIs go through PrairieRunExt.
(function () {
  const SETTINGS_KEY = "prairierunSettings";
  const SECRETS_KEY = "prairierunSecrets";
  const FEED_AUTH_KEY = "prairierunFeedAuth";
  const SESSION_TOKEN_KEY = "prairierunFeedAuthToken";
  const PROFILE_SYNC_META_KEY = "prairierunProfileSyncMeta";
  const KEYWORD_FILTERS_KEY = "prairierunKeywordFilters";
  const HIDDEN_CALENDAR_KEY = "prairierunHiddenFromCalendar";
  const REMOVED_DEADLINES_KEY = "prairierunRemovedDeadlines";
  const ASSIGNMENT_LINKS_KEY = "prairierunAssignmentLinks";
  const DEADLINES_KEY = "prairierunDeadlines";
  const COURSE_LINKS_KEY = "prairierunCourseLinks";
  const COURSES_KEY = "prairierunCourses";
  const RELAY_STATUS_KEY = "prairierunRelayStatus";
  const COURSE_FEEDS_KEY = "prairierunCourseFeeds";

  const DEFAULT_CONVEX_SITE_URL = "https://admired-wildebeest-287.convex.site";
  const DEFAULT_CONVEX_CLOUD_URL = "https://admired-wildebeest-287.convex.cloud";
  const DEFAULT_RELAY_URL = "https://prairierun-feed.vercel.app";

  // A disabled Convex deployment answers every request with an opaque
  // `[Request ID: ...] Server Error`. Treat that (and network failure) as an
  // outage: return a result instead of throwing, show it in the dashboard, and
  // leave locally stored feed data untouched so the ICS feed keeps working.
  const OUTAGE_RE = /exceeded the free plan limits|deployments? (?:have been |has been )?disabled|Server Error|Request ID/i;
  const NETWORK_RE = /failed to fetch|networkerror|load failed|could not reach|timeout|aborted/i;
  const OUTAGE_MESSAGE = "Live feed sync is paused: the PrairieRun sign-in service is unavailable. Your existing feed keeps working.";
  const NETWORK_MESSAGE = "Could not reach the PrairieRun sign-in service. Your existing feed keeps working.";

  // Shown when the Convex deployment has no Google OAuth client configured
  // (AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET). Google answers such an authorize
  // request with an error page, which launchWebAuthFlow reports as a plain
  // cancellation, so the client checks the provider URL instead.
  const GOOGLE_NOT_CONFIGURED = "Google sign-in isn't set up for PrairieRun yet. Try again later.";
  const GOOGLE_MISCONFIGURED_RE = /redirect_uri_mismatch|invalid_client|deleted_client|unauthorized_client/i;
  const SIGN_IN_CANCELLED_RE = /did not approve|authorization page could not be loaded|user clos|user cancel|user dismiss|window was closed|access_denied/i;
  const SIGN_IN_EXPIRED_RE = /invalid verifier|invalid verification code|expired verification code/i;
  const UNAUTHENTICATED_RE = /unauth|not authenticated|invalid token|no identity/i;

  const outageState = { active: false, message: null, reason: null, checkedAt: 0 };
  const outageListeners = new Set();

  function ext() {
    return globalThis.PrairieRunExt || null;
  }

  // Classify a Convex failure without ever throwing. Raw request IDs and stack
  // detail never reach the UI; callers get one short, actionable sentence.
  function classifyConvexFailure(error) {
    const raw = error?.cause || error;
    const text = String(raw?.message || raw || error?.message || error || "");
    if (NETWORK_RE.test(text)) {
      return { outage: true, message: NETWORK_MESSAGE };
    }
    if (OUTAGE_RE.test(text)) {
      return { outage: true, message: OUTAGE_MESSAGE };
    }
    const display = String(error?.message || error || "").trim();
    return {
      outage: false,
      message: display && display.length <= 160 ? display : "Something went wrong. Try again in a minute.",
    };
  }

  function emitOutage() {
    const snapshot = getOutageState();
    for (const listener of [...outageListeners]) {
      try {
        listener(snapshot);
      } catch { /* listeners are best effort */ }
    }
  }

  function getOutageState() {
    return {
      active: outageState.active,
      message: outageState.message,
      reason: outageState.reason,
      checkedAt: outageState.checkedAt,
    };
  }

  function reportOutage(error, fallbackMessage) {
    const info = classifyConvexFailure(error);
    if (info.outage) {
      const raw = error?.cause || error;
      outageState.active = true;
      outageState.message = fallbackMessage || info.message;
      outageState.reason = String(raw?.message || raw || "");
      outageState.checkedAt = Date.now();
      emitOutage();
    }
    return info;
  }

  function clearOutage() {
    if (!outageState.active) return;
    outageState.active = false;
    outageState.message = null;
    outageState.reason = null;
    outageState.checkedAt = Date.now();
    emitOutage();
  }

  function subscribeToOutage(listener) {
    if (typeof listener !== "function") return () => {};
    outageListeners.add(listener);
    return () => outageListeners.delete(listener);
  }

  // The shared non-throwing boundary for Convex calls. `call` is a zero-arg
  // function so callers can pass either an action or a mutation. Success and
  // failure both come back as data; UI code never needs a try/catch.
  async function safeConvexRequest(call, fallbackMessage) {
    try {
      const data = await call();
      return { ok: true, data };
    } catch (error) {
      const info = reportOutage(error, fallbackMessage);
      return { ok: false, outage: info.outage, error: info.message };
    }
  }

  function resolveConvexUrls(input) {
    const raw = String(input || "").trim().replace(/\/+$/, "");
    if (!raw) {
      return {
        siteUrl: DEFAULT_CONVEX_SITE_URL,
        cloudUrl: DEFAULT_CONVEX_CLOUD_URL,
      };
    }
    let url;
    try {
      url = new URL(raw);
    } catch {
      return {
        siteUrl: DEFAULT_CONVEX_SITE_URL,
        cloudUrl: DEFAULT_CONVEX_CLOUD_URL,
      };
    }

    const host = url.hostname;
    if (host.endsWith(".convex.site")) {
      const base = host.slice(0, -".convex.site".length);
      return {
        siteUrl: `${url.protocol}//${host}`,
        cloudUrl: `${url.protocol}//${base}.convex.cloud`,
      };
    }
    if (host.endsWith(".convex.cloud")) {
      const base = host.slice(0, -".convex.cloud".length);
      return {
        siteUrl: `${url.protocol}//${base}.convex.site`,
        cloudUrl: `${url.protocol}//${host}`,
      };
    }

    return {
      siteUrl: `${url.protocol}//${host}`,
      cloudUrl: `${url.protocol}//${host}`,
    };
  }

  function getRedirectUrl() {
    const api = ext();
    if (api && typeof api.identityGetRedirectURL === "function") {
      try {
        const u = api.identityGetRedirectURL("convex");
        if (u) return u;
      } catch { /* fall through */ }
      try {
        const u = api.identityGetRedirectURL();
        if (u) return u;
      } catch { /* fall through */ }
    }
    return `https://${api?.runtime?.id || "prairierun"}.chromiumapp.org/convex`;
  }

  async function callConvexAction(cloudUrl, path, args, token) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const response = await fetch(`${cloudUrl}/api/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        path,
        args,
        format: "json",
      }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Convex action ${path} failed (${response.status}): ${body.slice(0, 150)}`);
    }
    const data = await response.json();
    if (data.status === "error") {
      throw new Error(data.errorMessage || `Convex action ${path} failed.`);
    }
    return data.value !== undefined ? data.value : data;
  }

  async function callConvexMutation(cloudUrl, token, path, args) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const response = await fetch(`${cloudUrl}/api/mutation`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        path,
        args,
        format: "json",
      }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Convex mutation ${path} failed (${response.status}): ${body.slice(0, 150)}`);
    }
    const data = await response.json();
    if (data.status === "error") {
      throw new Error(data.errorMessage || `Convex mutation ${path} failed.`);
    }
    return data.value !== undefined ? data.value : data;
  }

  async function callConvexQuery(cloudUrl, token, path, args = {}) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const response = await fetch(`${cloudUrl}/api/query`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        path,
        args,
        format: "json",
      }),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Convex query ${path} failed (${response.status}): ${body.slice(0, 150)}`);
    }
    const data = await response.json();
    if (data.status === "error") {
      throw new Error(data.errorMessage || `Convex query ${path} failed.`);
    }
    return data.value !== undefined ? data.value : data;
  }

  function hasCustomLocalState(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return false;
    const settings = snapshot.settings || {};
    const sources = settings.sources || {};
    for (const [id, entry] of Object.entries(sources)) {
      if (id !== "prairielearn" && entry?.enabled === true) return true;
    }
    if (Array.isArray(settings.courseWebsites) && settings.courseWebsites.length > 0) return true;
    if (typeof snapshot.canvasFeedUrl === "string" && snapshot.canvasFeedUrl.trim()) return true;
    if (Array.isArray(snapshot.keywordFilters) && snapshot.keywordFilters.length > 0) return true;
    if (Array.isArray(snapshot.hiddenFromCalendar) && snapshot.hiddenFromCalendar.length > 0) return true;
    if (Array.isArray(snapshot.removedDeadlines) && snapshot.removedDeadlines.length > 0) return true;
    if (Array.isArray(snapshot.deadlines) && snapshot.deadlines.length > 0) return true;
    if (snapshot.courseLinks && Object.keys(snapshot.courseLinks).length > 0) return true;
    if (Array.isArray(snapshot.courses) && snapshot.courses.length > 0) return true;
    return false;
  }

  async function collectLocalProfileSnapshot() {
    const api = ext();
    if (!api?.storageLocalGet) return { snapshot: {}, lastSyncedAt: 0, customized: false };
    const stored = (await api.storageLocalGet([
      SETTINGS_KEY,
      SECRETS_KEY,
      KEYWORD_FILTERS_KEY,
      HIDDEN_CALENDAR_KEY,
      REMOVED_DEADLINES_KEY,
      ASSIGNMENT_LINKS_KEY,
      DEADLINES_KEY,
      COURSE_LINKS_KEY,
      COURSES_KEY,
      RELAY_STATUS_KEY,
      COURSE_FEEDS_KEY,
      PROFILE_SYNC_META_KEY,
    ])) || {};

    const settings = stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object" ? stored[SETTINGS_KEY] : {};
    const secrets = stored[SECRETS_KEY] && typeof stored[SECRETS_KEY] === "object" ? stored[SECRETS_KEY] : {};
    const keywordFilters = Array.from(new Set([
      ...(Array.isArray(settings.keywordFilters) ? settings.keywordFilters : []),
      ...(Array.isArray(stored[KEYWORD_FILTERS_KEY]) ? stored[KEYWORD_FILTERS_KEY] : []),
    ].map((k) => String(k || "").trim()).filter(Boolean)));

    const relaySettings = settings.relay && typeof settings.relay === "object"
      ? {
          enabled: settings.relay.enabled === true,
          ...(typeof settings.relay.relayUrl === "string" ? { relayUrl: settings.relay.relayUrl } : {}),
          ...(typeof settings.relay.feedId === "string" ? { feedId: settings.relay.feedId } : {}),
          ...(typeof settings.relay.authAccount === "string" ? { authAccount: settings.relay.authAccount } : {}),
        }
      : undefined;

    const cleanSettings = { ...settings };
    if (relaySettings) cleanSettings.relay = relaySettings;
    cleanSettings.keywordFilters = keywordFilters;

    const relayStatusRaw = stored[RELAY_STATUS_KEY] && typeof stored[RELAY_STATUS_KEY] === "object"
      ? stored[RELAY_STATUS_KEY]
      : null;
    const relayStatus = relayStatusRaw
      ? {
          ...(typeof relayStatusRaw.url === "string" ? { url: relayStatusRaw.url } : {}),
          ...(typeof relayStatusRaw.feedId === "string" ? { feedId: relayStatusRaw.feedId } : {}),
          ...(relayStatusRaw.publishedAt != null ? { publishedAt: relayStatusRaw.publishedAt } : {}),
          ...(typeof relayStatusRaw.count === "number" ? { count: relayStatusRaw.count } : {}),
          ...(typeof relayStatusRaw.contentHash === "string" ? { contentHash: relayStatusRaw.contentHash } : {}),
          ...(typeof relayStatusRaw.state === "string" ? { state: relayStatusRaw.state } : {}),
        }
      : null;

    const snapshot = {
      settings: cleanSettings,
      canvasFeedUrl: typeof secrets.canvasFeedUrl === "string" ? secrets.canvasFeedUrl : "",
      keywordFilters,
      hiddenFromCalendar: Array.isArray(stored[HIDDEN_CALENDAR_KEY]) ? stored[HIDDEN_CALENDAR_KEY] : [],
      removedDeadlines: Array.isArray(stored[REMOVED_DEADLINES_KEY]) ? stored[REMOVED_DEADLINES_KEY] : [],
      assignmentLinks: stored[ASSIGNMENT_LINKS_KEY] && typeof stored[ASSIGNMENT_LINKS_KEY] === "object" ? stored[ASSIGNMENT_LINKS_KEY] : {},
      deadlines: Array.isArray(stored[DEADLINES_KEY]) ? stored[DEADLINES_KEY].slice(0, 500) : [],
      courseLinks: stored[COURSE_LINKS_KEY] && typeof stored[COURSE_LINKS_KEY] === "object" ? stored[COURSE_LINKS_KEY] : {},
      courses: Array.isArray(stored[COURSES_KEY]) ? stored[COURSES_KEY].slice(0, 200) : [],
      relayStatus,
      courseFeeds: stored[COURSE_FEEDS_KEY] && typeof stored[COURSE_FEEDS_KEY] === "object" ? stored[COURSE_FEEDS_KEY] : {},
      clientUpdatedAt: Date.now(),
    };
    const meta = stored[PROFILE_SYNC_META_KEY] && typeof stored[PROFILE_SYNC_META_KEY] === "object"
      ? stored[PROFILE_SYNC_META_KEY]
      : {};
    return {
      snapshot,
      lastSyncedAt: Number(meta.lastSyncedAt) || 0,
      customized: hasCustomLocalState(snapshot),
    };
  }

  async function applyRemoteProfileSnapshot(remoteState, updatedAt, { feedId, relayUrl } = {}) {
    const api = ext();
    if (!api?.storageLocalGet || !api?.storageLocalSet || !remoteState || typeof remoteState !== "object") return false;
    const stored = (await api.storageLocalGet([SETTINGS_KEY, SECRETS_KEY])) || {};
    const localSettings = stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object" ? stored[SETTINGS_KEY] : {};
    const localSecrets = stored[SECRETS_KEY] && typeof stored[SECRETS_KEY] === "object" ? stored[SECRETS_KEY] : {};

    const remoteSettings = remoteState.settings && typeof remoteState.settings === "object" ? remoteState.settings : {};
    const nextRelay = {
      ...(localSettings.relay || {}),
      ...(remoteSettings.relay || {}),
      enabled: true,
      feedId: feedId || localSettings.relay?.feedId || remoteSettings.relay?.feedId,
      relayUrl: localSettings.relay?.relayUrl || remoteSettings.relay?.relayUrl || relayUrl || DEFAULT_RELAY_URL,
      authAccount: "google",
    };

    const keywordFilters = Array.from(new Set([
      ...(Array.isArray(remoteState.keywordFilters) ? remoteState.keywordFilters : []),
      ...(Array.isArray(remoteSettings.keywordFilters) ? remoteSettings.keywordFilters : []),
    ].map((k) => String(k || "").trim()).filter(Boolean)));

    const mergedSettings = {
      ...localSettings,
      ...remoteSettings,
      keywordFilters,
      relay: nextRelay,
    };

    const nextSecrets = { ...localSecrets };
    if (typeof remoteState.canvasFeedUrl === "string" && remoteState.canvasFeedUrl.trim()) {
      nextSecrets.canvasFeedUrl = remoteState.canvasFeedUrl.trim();
    }

    const updates = {
      [SETTINGS_KEY]: mergedSettings,
      [SECRETS_KEY]: nextSecrets,
      [KEYWORD_FILTERS_KEY]: keywordFilters,
      [HIDDEN_CALENDAR_KEY]: Array.isArray(remoteState.hiddenFromCalendar) ? remoteState.hiddenFromCalendar : [],
      [REMOVED_DEADLINES_KEY]: Array.isArray(remoteState.removedDeadlines) ? remoteState.removedDeadlines : [],
      [PROFILE_SYNC_META_KEY]: { lastSyncedAt: Number(updatedAt) || Date.now(), lastPulledAt: Date.now() },
    };
    if (remoteState.assignmentLinks && typeof remoteState.assignmentLinks === "object") {
      updates[ASSIGNMENT_LINKS_KEY] = remoteState.assignmentLinks;
    }
    if (Array.isArray(remoteState.deadlines)) {
      updates[DEADLINES_KEY] = remoteState.deadlines;
    }
    if (remoteState.courseLinks && typeof remoteState.courseLinks === "object") {
      updates[COURSE_LINKS_KEY] = remoteState.courseLinks;
    }
    if (Array.isArray(remoteState.courses)) {
      updates[COURSES_KEY] = remoteState.courses;
    }
    if (remoteState.relayStatus && typeof remoteState.relayStatus === "object" && remoteState.relayStatus.url) {
      if (!nextRelay.feedId || !remoteState.relayStatus.feedId || remoteState.relayStatus.feedId === nextRelay.feedId) {
        updates[RELAY_STATUS_KEY] = remoteState.relayStatus;
      }
    }
    if (remoteState.courseFeeds && typeof remoteState.courseFeeds === "object") {
      updates[COURSE_FEEDS_KEY] = remoteState.courseFeeds;
    }

    await api.storageLocalSet(updates);
    return true;
  }

  // Short, human-readable text for request failures against the Convex
  // deployment. Never surfaces raw Convex request IDs or stack details.
  function shortServiceError(err, fallback) {
    const msg = String(err?.message || err || "");
    if (UNAUTHENTICATED_RE.test(msg)) {
      return "Sign-in didn't stick. Please sign in with Google again.";
    }
    if (/failed to fetch|networkerror|load failed|could not reach/i.test(msg)) {
      return "Could not reach the PrairieRun sign-in service. Check your connection and try again.";
    }
    // Convex reports both real outages and backend config errors as an opaque
    // `[Request ID: ...] Server Error`, so callers supply the useful wording.
    if (/Internal Server Error|\(500\)|Request ID/i.test(msg)) return fallback;
    const trimmed = msg.trim();
    if (!trimmed || trimmed.length > 160) return fallback;
    return trimmed;
  }

  // Google-specific wrapping around the shared service error text.
  function shortAuthError(err, fallback) {
    const msg = String(err?.message || err || "");
    if (/only one web auth flow/i.test(msg)) {
      return "Another Google sign-in is already open. Close that window, wait a second, then try again.";
    }
    if (SIGN_IN_CANCELLED_RE.test(msg)) return "Google sign-in was cancelled.";
    if (GOOGLE_MISCONFIGURED_RE.test(msg)) return GOOGLE_NOT_CONFIGURED;
    if (SIGN_IN_EXPIRED_RE.test(msg)) return "Sign-in expired before it completed. Please sign in again.";
    return shortServiceError(err, fallback);
  }

  function wrapAuthError(err, fallback) {
    const wrapped = new Error(shortAuthError(err, fallback));
    if (err !== undefined && err !== null) wrapped.cause = err;
    return wrapped;
  }

  // Extract client_id when present. Never fetch the Convex mid-URL from the
  // options page: that request is CORS-blocked and can consume the one-time
  // auth code before launchWebAuthFlow runs.
  function googleClientId(url) {
    try {
      const id = String(new URL(url).searchParams.get("client_id") || "").trim();
      if (!id || id === "undefined" || id === "null") return "";
      return id;
    } catch {
      return "";
    }
  }

  async function signInWithGoogle({ convexUrl } = {}) {
    const api = ext();
    if (!api || typeof api.identityLaunchWebAuthFlow !== "function") {
      throw new Error("Web authentication flow is unavailable in this environment.");
    }
    const { siteUrl, cloudUrl } = resolveConvexUrls(convexUrl);
    const redirectUrl = getRedirectUrl();

    // Leg 1: ask Convex Auth where Google's consent screen is. It returns the
    // /api/auth/signin/google URL (with the required verifier `code` param)
    // plus the verifier that leg 3 must present.
    let started;
    try {
      started = await callConvexAction(cloudUrl, "auth:signIn", {
        provider: "google",
        params: { redirectTo: redirectUrl },
      });
    } catch (err) {
      throw wrapAuthError(err, "Could not start Google sign-in. Try again in a minute.");
    }
    const authorizeUrl = started?.redirect;
    const verifier = started?.verifier;
    if (!authorizeUrl || !verifier) {
      throw new Error("The PrairieRun sign-in service is unavailable right now. Try again in a minute.");
    }
    // Only reject if this URL already carries an explicit broken client_id.
    // Real Convex mid-URLs omit client_id; do not fetch them from the page.
    if (new URL(authorizeUrl).searchParams.has("client_id") && !googleClientId(authorizeUrl)) {
      throw new Error(GOOGLE_NOT_CONFIGURED);
    }

    // Leg 2: open Google's consent screen. Convex's callback redirects the
    // popup back to our extension redirect URL with a one-time code.
    let responseUrl;
    try {
      responseUrl = await api.identityLaunchWebAuthFlow({
        url: authorizeUrl,
        interactive: true,
      });
    } catch (err) {
      throw wrapAuthError(err, "Google sign-in did not complete. Please try again.");
    }

    if (!responseUrl) {
      throw new Error("Google sign-in was cancelled or returned no response.");
    }

    const parsed = new URL(responseUrl);
    const code = parsed.searchParams.get("code");
    if (!code) {
      const errParam = parsed.searchParams.get("error_description") || parsed.searchParams.get("error") || "";
      throw wrapAuthError(errParam, "Google sign-in did not complete. Please try again.");
    }

    // Leg 3: exchange the one-time code + verifier for session tokens. This
    // must go through auth:signIn with params.code (no provider), exactly as
    // the Convex Auth client does.
    let exchange;
    try {
      exchange = await callConvexAction(cloudUrl, "auth:signIn", {
        params: { code },
        verifier,
      });
    } catch (err) {
      throw wrapAuthError(err, "Could not finish signing in. Try again in a minute.");
    }

    const token = exchange?.tokens?.token || exchange?.token;
    if (!token) {
      throw new Error("Sign-in expired before it completed. Please sign in again.");
    }

    return { token, cloudUrl, siteUrl };
  }

  // Never reject to callers: a disabled backend must leave the local feed
  // intact and report a degraded result the dashboard can display.
  async function authenticateAndHydrate(options = {}) {
    try {
      return await hydrateFeedAuth(options);
    } catch (error) {
      const info = reportOutage(error);
      return { ok: false, degraded: true, outage: info.outage, error: info.message };
    }
  }

  async function hydrateFeedAuth({ convexUrl, relayUrl } = {}) {
    const api = ext();
    if (!api) throw new Error("PrairieRunExt is unavailable.");

    const { token, cloudUrl } = await signInWithGoogle({ convexUrl });

    // Read existing local settings & secrets to see if we have an anonymous feed to migrate
    const stored = (await api.storageLocalGet?.([SETTINGS_KEY, SECRETS_KEY])) || {};
    const settings = stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object" ? stored[SETTINGS_KEY] : {};
    const secrets = stored[SECRETS_KEY] && typeof stored[SECRETS_KEY] === "object" ? stored[SECRETS_KEY] : {};

    const currentRelay = settings.relay && typeof settings.relay === "object" ? settings.relay : {};
    const legacyFeedId = currentRelay.feedId;
    const legacyKey = secrets.relayPublishKey;
    const isAnonymous = Boolean(legacyFeedId && legacyKey && !currentRelay.authAccount);

    let feedData;
    let migrated = false;

    const FEED_FAILURE = "Could not load your PrairieRun feed. Try again in a minute.";

    if (isAnonymous) {
      // First sign-in: attempt to adopt existing anonymous feed
      try {
        const linkResult = await callConvexMutation(cloudUrl, token, "feeds:linkLegacyFeed", {
          legacyFeedId,
          legacyKey,
        });
        feedData = linkResult;
        migrated = Boolean(linkResult.migrated);
      } catch (_err) {
        // If legacy linking fails (e.g. key mismatch or conflict), fall back to getOrCreateFeed
        try {
          feedData = await callConvexMutation(cloudUrl, token, "feeds:getOrCreateFeed", {});
        } catch (err) {
          const wrapped = new Error(shortServiceError(err, FEED_FAILURE));
          wrapped.cause = err;
          throw wrapped;
        }
      }
    } else {
      // Second device or new activation: load or create feed for signed-in user
      try {
        feedData = await callConvexMutation(cloudUrl, token, "feeds:getOrCreateFeed", {});
      } catch (err) {
        const wrapped = new Error(shortServiceError(err, FEED_FAILURE));
        wrapped.cause = err;
        throw wrapped;
      }
    }

    const feedId = feedData?.feedId;
    const key = feedData?.key;
    if (!feedId || !key) {
      throw new Error("The PrairieRun feed service did not return a feed. Try again in a minute.");
    }

    // A changed feed id means the stored publish state (URL, content hash)
    // belongs to another feed. Drop it so the next publish uploads under the
    // signed-in feed instead of reusing the old blob URL.
    if (currentRelay.feedId && currentRelay.feedId !== feedId && api.storageLocalSet) {
      try {
        await api.storageLocalSet({ prairierunRelayStatus: { feedId } });
      } catch { /* stale status is corrected by the next publish */ }
    }

    // Hydrate local relay settings & secrets
    const nextRelay = {
      ...currentRelay,
      enabled: true,
      feedId,
      relayUrl: currentRelay.relayUrl || relayUrl || DEFAULT_RELAY_URL,
      authAccount: "google",
    };
    await api.storageLocalSet?.({
      [SETTINGS_KEY]: { ...settings, relay: nextRelay },
      [SECRETS_KEY]: { ...secrets, relayPublishKey: key },
      [FEED_AUTH_KEY]: {
        signedIn: true,
        authAccount: "google",
        signedInAt: Date.now(),
      },
    });

    // Save session token in memory / storage.session (never storage.local per AGENTS.md)
    if (typeof api.setSessionValue === "function") {
      try {
        await api.setSessionValue(SESSION_TOKEN_KEY, token);
      } catch { /* best effort */ }
    }

    // Best-effort cross-device profile sync (settings, enabled sources, websites,
    // Canvas feed URL, exclude filters, cached digest & course links). Never fails
    // sign-in if profile:syncProfile isn't deployed/mocked or encounters a flake.
    let profileAction = null;
    try {
      const { snapshot, lastSyncedAt, customized } = await collectLocalProfileSnapshot();
      const syncResult = await callConvexMutation(cloudUrl, token, "profile:syncProfile", {
        localStateJson: JSON.stringify(snapshot),
        localHasCustomizations: customized,
        lastSyncedAt,
      });
      profileAction = syncResult?.action || null;
      if (profileAction === "pulled" && syncResult?.state) {
        await applyRemoteProfileSnapshot(syncResult.state, syncResult.updatedAt, {
          feedId,
          relayUrl: nextRelay.relayUrl,
        });
      } else if (profileAction === "pushed" && syncResult?.updatedAt) {
        await api.storageLocalSet?.({
          [PROFILE_SYNC_META_KEY]: { lastSyncedAt: syncResult.updatedAt, lastPushedAt: Date.now() },
        });
      }
    } catch { /* best effort so feed auth still completes */ }

    clearOutage();

    return {
      ok: true,
      feedId,
      key,
      migrated,
      relayUrl: nextRelay.relayUrl,
      ...(profileAction ? { profileAction } : {}),
    };
  }

  async function hasActiveSession() {
    const api = ext();
    if (!api || typeof api.getSessionValue !== "function") return false;
    try {
      return Boolean(await api.getSessionValue(SESSION_TOKEN_KEY));
    } catch {
      return false;
    }
  }

  async function pushLocalProfile({ convexUrl } = {}) {
    const api = ext();
    if (!api || typeof api.getSessionValue !== "function") return { ok: false, skipped: "unavailable" };
    let token;
    try {
      token = await api.getSessionValue(SESSION_TOKEN_KEY);
    } catch {
      token = null;
    }
    if (!token) return { ok: false, skipped: "unauthenticated" };

    const { cloudUrl } = resolveConvexUrls(convexUrl);
    const { snapshot } = await collectLocalProfileSnapshot();
    const res = await safeConvexRequest(
      () => callConvexMutation(cloudUrl, token, "profile:saveProfile", {
        stateJson: JSON.stringify(snapshot),
        updatedAt: snapshot.clientUpdatedAt || Date.now(),
      }),
      "Could not sync settings to your PrairieRun account."
    );
    if (!res.ok) return res;
    if (res.data?.stale && res.data?.state) {
      await applyRemoteProfileSnapshot(res.data.state, res.data.updatedAt);
      return { ok: true, action: "pulled", updatedAt: res.data.updatedAt };
    }
    if (res.data?.updatedAt) {
      await api.storageLocalSet?.({
        [PROFILE_SYNC_META_KEY]: { lastSyncedAt: res.data.updatedAt, lastPushedAt: Date.now() },
      });
    }
    clearOutage();
    return { ok: true, action: "pushed", updatedAt: res.data?.updatedAt };
  }

  async function pullRemoteProfileIfNewer({ convexUrl } = {}) {
    const api = ext();
    if (!api || typeof api.getSessionValue !== "function") return { ok: false, skipped: "unavailable" };
    let token;
    try {
      token = await api.getSessionValue(SESSION_TOKEN_KEY);
    } catch {
      token = null;
    }
    if (!token) return { ok: false, skipped: "unauthenticated" };

    const { cloudUrl } = resolveConvexUrls(convexUrl);
    const storedMeta = (await api.storageLocalGet?.(PROFILE_SYNC_META_KEY)) || {};
    const lastSyncedAt = Number(storedMeta[PROFILE_SYNC_META_KEY]?.lastSyncedAt) || 0;
    const res = await safeConvexRequest(
      () => callConvexQuery(cloudUrl, token, "profile:getProfile", {}),
      "Could not check synced PrairieRun profile."
    );
    if (!res.ok) return res;
    const remote = res.data;
    if (!remote?.state || !remote?.updatedAt || remote.updatedAt <= lastSyncedAt) {
      return { ok: true, action: "noop" };
    }
    await applyRemoteProfileSnapshot(remote.state, remote.updatedAt);
    clearOutage();
    return { ok: true, action: "pulled", updatedAt: remote.updatedAt };
  }

  // Re-read feed credentials with the cached session token (no Google popup).
  // Used when a signed-in publish fails with a stale key. On a Convex outage it
  // returns a result object and does not touch the existing feed credentials,
  // so options-feed.js can fall back to the anonymous relay path.
  async function refreshFeedCredentials({ convexUrl, relayUrl } = {}) {
    const api = ext();
    if (!api) return { ok: false, error: "PrairieRun is unavailable in this context." };
    if (typeof api.getSessionValue !== "function") {
      return { ok: false, error: "Sign in with Google to refresh your feed." };
    }

    let token;
    try {
      token = await api.getSessionValue(SESSION_TOKEN_KEY);
    } catch {
      return { ok: false, error: "Could not read your sign-in session." };
    }
    if (!token) return { ok: false, error: "Sign in with Google to refresh your feed." };

    const { cloudUrl } = resolveConvexUrls(convexUrl);
    const result = await safeConvexRequest(
      () => callConvexMutation(cloudUrl, token, "feeds:getOrCreateFeed", {}),
      "Could not refresh your feed. Your existing feed stays available."
    );
    if (!result.ok) {
      return { ok: false, degraded: true, outage: Boolean(result.outage), error: result.error };
    }

    const feedId = result.data?.feedId;
    const key = result.data?.key;
    if (!feedId || !key) {
      return { ok: false, error: "The feed service did not return credentials. Your existing feed stays available." };
    }

    try {
      const stored = (await api.storageLocalGet?.([SETTINGS_KEY, SECRETS_KEY])) || {};
      const settings = stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object" ? stored[SETTINGS_KEY] : {};
      const secrets = stored[SECRETS_KEY] && typeof stored[SECRETS_KEY] === "object" ? stored[SECRETS_KEY] : {};
      const currentRelay = settings.relay && typeof settings.relay === "object" ? settings.relay : {};
      const nextRelay = {
        ...currentRelay,
        enabled: true,
        feedId,
        relayUrl: currentRelay.relayUrl || relayUrl || DEFAULT_RELAY_URL,
        authAccount: "google",
      };
      await api.storageLocalSet?.({
        [SETTINGS_KEY]: { ...settings, relay: nextRelay },
        [SECRETS_KEY]: { ...secrets, relayPublishKey: key },
        [FEED_AUTH_KEY]: {
          signedIn: true,
          authAccount: "google",
          signedInAt: Date.now(),
        },
      });
      clearOutage();
      return { ok: true, feedId, key, relayUrl: nextRelay.relayUrl };
    } catch (error) {
      const info = reportOutage(error);
      return { ok: false, degraded: true, outage: info.outage, error: info.message };
    }
  }

  async function signOut({ convexUrl } = {}) {
    const api = ext();
    if (!api) return { ok: true };

    const { cloudUrl } = resolveConvexUrls(convexUrl);

    // Attempt server sign-out if token is in session (the bearer token
    // identifies the session Convex Auth should invalidate).
    if (typeof api.getSessionValue === "function") {
      try {
        const token = await api.getSessionValue(SESSION_TOKEN_KEY);
        if (token) {
          await callConvexAction(cloudUrl, "auth:signOut", {}, token).catch(() => {});
        }
      } catch { /* best effort */ }
    }

    // Clear session token
    if (typeof api.removeSessionValue === "function") {
      try {
        await api.removeSessionValue(SESSION_TOKEN_KEY);
      } catch { /* best effort */ }
    }

    // Update settings: remove authAccount tag from relay settings
    const stored = (await api.storageLocalGet?.([SETTINGS_KEY, FEED_AUTH_KEY])) || {};
    const settings = stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object" ? stored[SETTINGS_KEY] : {};
    if (settings.relay && typeof settings.relay === "object") {
      const nextRelay = { ...settings.relay };
      delete nextRelay.authAccount;
      await api.storageLocalSet?.({ [SETTINGS_KEY]: { ...settings, relay: nextRelay } });
    }

    // Clear feed auth & profile sync watermark
    try {
      await api.storageLocalSet?.({
        [FEED_AUTH_KEY]: { signedIn: false },
        [PROFILE_SYNC_META_KEY]: { lastSyncedAt: 0 },
      });
    } catch { /* best effort */ }

    return { ok: true };
  }

  async function getAuthStatus() {
    const api = ext();
    if (!api) return { signedIn: false };
    const stored = (await api.storageLocalGet?.([SETTINGS_KEY, FEED_AUTH_KEY])) || {};
    const settings = stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object" ? stored[SETTINGS_KEY] : {};
    const authState = stored[FEED_AUTH_KEY] && typeof stored[FEED_AUTH_KEY] === "object" ? stored[FEED_AUTH_KEY] : {};
    const relay = settings.relay && typeof settings.relay === "object" ? settings.relay : {};

    const signedIn = Boolean(authState.signedIn && relay.authAccount === "google");
    return {
      signedIn,
      authAccount: relay.authAccount || null,
      feedId: relay.feedId || null,
      relayUrl: relay.relayUrl || DEFAULT_RELAY_URL,
    };
  }

  const api = {
    DEFAULT_CONVEX_SITE_URL,
    DEFAULT_CONVEX_CLOUD_URL,
    DEFAULT_RELAY_URL,
    resolveConvexUrls,
    getRedirectUrl,
    googleClientId,
    shortAuthError,
    shortServiceError,
    classifyConvexFailure,
    getOutageState,
    subscribeToOutage,
    clearOutage,
    safeConvexRequest,
    signInWithGoogle,
    authenticateAndHydrate,
    refreshFeedCredentials,
    signOut,
    getAuthStatus,
    hasActiveSession,
    collectLocalProfileSnapshot,
    hasCustomLocalState,
    applyRemoteProfileSnapshot,
    pushLocalProfile,
    pullRemoteProfileIfNewer,
    callConvexAction,
    callConvexMutation,
    callConvexQuery,
  };

  globalThis.PrairieRunFeedAuth = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
