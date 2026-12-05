// Convex cross-device user profile sync for PrairieRun.
//
// Stores portable user configuration and cached view state per authenticated user:
//   - settings (enabled sources, courseWebsites, keywordFilters, reminders, layout, relay config)
//   - canvasFeedUrl (secret ICS subscription URL)
//   - keywordFilters, hiddenFromCalendar, removedDeadlines, assignmentLinks
//   - cached deadlines (Digest), courseLinks, enrolled courses, relayStatus, courseFeeds
//
// Browser session cookies and Google OAuth / Convex JWT tokens stay strictly
// browser-local and are NEVER stored or accepted here.
import { mutation, query } from "./_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";

const MAX_STATE_JSON_BYTES = 750_000;
const MAX_DEADLINES = 500;
const MAX_COURSES = 200;

function stringArray(value: any, max = 500): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const s = typeof entry === "string" ? entry.trim() : "";
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function sanitizeSettings(raw: any) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, any> = {};
  if (typeof raw.completionThreshold === "number" && Number.isFinite(raw.completionThreshold)) {
    out.completionThreshold = raw.completionThreshold;
  }
  if (typeof raw.notificationLeadMinutes === "number" && Number.isFinite(raw.notificationLeadMinutes)) {
    out.notificationLeadMinutes = raw.notificationLeadMinutes;
  }
  if (typeof raw.showUndatedAssignments === "boolean") {
    out.showUndatedAssignments = raw.showUndatedAssignments;
  }
  if (raw.assignmentView === "ordered" || raw.assignmentView === "class") {
    out.assignmentView = raw.assignmentView;
  }
  if (typeof raw.syncIntervalMinutes === "number" && Number.isFinite(raw.syncIntervalMinutes)) {
    out.syncIntervalMinutes = raw.syncIntervalMinutes;
  }
  if (raw.googleCalendarLayout === "single" || raw.googleCalendarLayout === "per_course") {
    out.googleCalendarLayout = raw.googleCalendarLayout;
  }
  if (typeof raw.prairieLearnOrigin === "string") {
    out.prairieLearnOrigin = raw.prairieLearnOrigin;
  }
  if (raw.sources && typeof raw.sources === "object" && !Array.isArray(raw.sources)) {
    const sources: Record<string, any> = {};
    for (const [id, entry] of Object.entries(raw.sources)) {
      if (!entry || typeof entry !== "object") continue;
      const clean: Record<string, any> = {};
      if (typeof (entry as any).enabled === "boolean") clean.enabled = (entry as any).enabled;
      if (typeof (entry as any).plannerApi === "boolean") clean.plannerApi = (entry as any).plannerApi;
      sources[id] = clean;
    }
    out.sources = sources;
  }
  if (Array.isArray(raw.courseWebsites)) {
    out.courseWebsites = stringArray(raw.courseWebsites, 50);
  }
  if (Array.isArray(raw.keywordFilters)) {
    out.keywordFilters = stringArray(raw.keywordFilters, 200);
  }
  if (raw.relay && typeof raw.relay === "object" && !Array.isArray(raw.relay)) {
    const relay: Record<string, any> = {};
    if (typeof raw.relay.enabled === "boolean") relay.enabled = raw.relay.enabled;
    if (typeof raw.relay.relayUrl === "string") relay.relayUrl = raw.relay.relayUrl;
    if (typeof raw.relay.feedId === "string") relay.feedId = raw.relay.feedId;
    if (typeof raw.relay.authAccount === "string") relay.authAccount = raw.relay.authAccount;
    out.relay = relay;
  }
  return out;
}

function sanitizeRelayStatus(raw: any) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, any> = {};
  if (typeof raw.url === "string") out.url = raw.url;
  if (typeof raw.feedId === "string") out.feedId = raw.feedId;
  if (typeof raw.publishedAt === "string" || typeof raw.publishedAt === "number") out.publishedAt = raw.publishedAt;
  if (typeof raw.count === "number" && Number.isFinite(raw.count)) out.count = raw.count;
  if (typeof raw.contentHash === "string") out.contentHash = raw.contentHash;
  if (typeof raw.state === "string") out.state = raw.state;
  return Object.keys(out).length ? out : null;
}

function sanitizeStringMap(raw: any, max = 200) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key === "string" && typeof value === "string" && key.trim() && value.trim()) {
      out[key] = value;
      count += 1;
      if (count >= max) break;
    }
  }
  return out;
}

export function sanitizeProfileState(raw: any) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const deadlines = Array.isArray(input.deadlines)
    ? input.deadlines.filter((item: any) => item && typeof item === "object").slice(0, MAX_DEADLINES)
    : [];
  const courses = Array.isArray(input.courses)
    ? input.courses.filter((item: any) => item && typeof item === "object").slice(0, MAX_COURSES)
    : [];
  const courseLinks = input.courseLinks && typeof input.courseLinks === "object" && !Array.isArray(input.courseLinks)
    ? input.courseLinks
    : {};
  const assignmentLinks = input.assignmentLinks && typeof input.assignmentLinks === "object" && !Array.isArray(input.assignmentLinks)
    ? input.assignmentLinks
    : {};

  return {
    settings: sanitizeSettings(input.settings),
    canvasFeedUrl: typeof input.canvasFeedUrl === "string" ? input.canvasFeedUrl.trim() : "",
    keywordFilters: stringArray(input.keywordFilters, 200),
    hiddenFromCalendar: stringArray(input.hiddenFromCalendar, 1000),
    removedDeadlines: stringArray(input.removedDeadlines, 1000),
    assignmentLinks,
    deadlines,
    courseLinks,
    courses,
    relayStatus: sanitizeRelayStatus(input.relayStatus),
    courseFeeds: sanitizeStringMap(input.courseFeeds, 100),
    clientUpdatedAt: typeof input.clientUpdatedAt === "number" && Number.isFinite(input.clientUpdatedAt)
      ? input.clientUpdatedAt
      : Date.now(),
  };
}

function parseAndSerializeProfile(rawJson: string) {
  let parsed: any;
  try {
    parsed = JSON.parse(rawJson || "{}");
  } catch {
    throw new Error("Invalid profile JSON payload.");
  }
  const clean = sanitizeProfileState(parsed);
  let serialized = JSON.stringify(clean);
  if (serialized.length > MAX_STATE_JSON_BYTES && clean.deadlines.length > 100) {
    clean.deadlines = clean.deadlines.slice(0, 100);
    serialized = JSON.stringify(clean);
  }
  if (serialized.length > MAX_STATE_JSON_BYTES) {
    throw new Error("Profile payload exceeds maximum size.");
  }
  return { clean, serialized };
}

export async function handleGetProfile(ctx: any, userId: string) {
  if (!userId) {
    throw new Error("Unauthenticated: must be signed in to load profile.");
  }
  const existing = await ctx.db
    .query("userProfiles")
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .first();
  if (!existing) return null;
  let state: any = {};
  try {
    state = sanitizeProfileState(JSON.parse(existing.stateJson));
  } catch {
    state = sanitizeProfileState({});
  }
  return { state, updatedAt: existing.updatedAt };
}

export async function handleSaveProfile(
  ctx: any,
  userId: string,
  stateJson: string,
  updatedAt?: number
) {
  if (!userId) {
    throw new Error("Unauthenticated: must be signed in to save profile.");
  }
  const { clean, serialized } = parseAndSerializeProfile(stateJson);
  const ts = typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : Date.now();
  const existing = await ctx.db
    .query("userProfiles")
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .first();

  if (existing) {
    // Reject stale overwrites if a newer remote timestamp already landed.
    if (ts < existing.updatedAt) {
      return { ok: false, stale: true, updatedAt: existing.updatedAt, state: sanitizeProfileState(JSON.parse(existing.stateJson)) };
    }
    await ctx.db.patch(existing._id, { stateJson: serialized, updatedAt: ts });
    return { ok: true, stale: false, updatedAt: ts, state: clean };
  }

  await ctx.db.insert("userProfiles", {
    userId,
    stateJson: serialized,
    updatedAt: ts,
  });
  return { ok: true, stale: false, updatedAt: ts, state: clean };
}

export async function handleSyncProfile(
  ctx: any,
  userId: string,
  args: {
    localStateJson: string;
    localHasCustomizations?: boolean;
    lastSyncedAt?: number;
  }
) {
  if (!userId) {
    throw new Error("Unauthenticated: must be signed in to sync profile.");
  }
  const existing = await ctx.db
    .query("userProfiles")
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .first();

  const lastSyncedAt = typeof args.lastSyncedAt === "number" && Number.isFinite(args.lastSyncedAt)
    ? args.lastSyncedAt
    : 0;
  const localCustomized = Boolean(args.localHasCustomizations);

  if (!existing) {
    if (!localCustomized) {
      return { action: "noop", state: null, updatedAt: 0 };
    }
    const { clean, serialized } = parseAndSerializeProfile(args.localStateJson);
    const ts = Date.now();
    await ctx.db.insert("userProfiles", {
      userId,
      stateJson: serialized,
      updatedAt: ts,
    });
    return { action: "pushed", state: clean, updatedAt: ts };
  }

  let remoteState: any;
  try {
    remoteState = sanitizeProfileState(JSON.parse(existing.stateJson));
  } catch {
    remoteState = sanitizeProfileState({});
  }

  // Pull when:
  // 1) This device has never synced and looks uncustomized (fresh install / laptop).
  // 2) The remote profile is strictly newer than this device's last sync watermark.
  if ((!lastSyncedAt && !localCustomized) || existing.updatedAt > lastSyncedAt) {
    return { action: "pulled", state: remoteState, updatedAt: existing.updatedAt };
  }

  if (localCustomized) {
    const { clean, serialized } = parseAndSerializeProfile(args.localStateJson);
    const ts = Math.max(Date.now(), existing.updatedAt + 1);
    await ctx.db.patch(existing._id, { stateJson: serialized, updatedAt: ts });
    return { action: "pushed", state: clean, updatedAt: ts };
  }

  return { action: "pulled", state: remoteState, updatedAt: existing.updatedAt };
}

export const getProfile = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Unauthenticated: must be signed in to load profile.");
    }
    return handleGetProfile(ctx, userId);
  },
});

export const saveProfile = mutation({
  args: {
    stateJson: v.string(),
    updatedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Unauthenticated: must be signed in to save profile.");
    }
    return handleSaveProfile(ctx, userId, args.stateJson, args.updatedAt);
  },
});

export const syncProfile = mutation({
  args: {
    localStateJson: v.string(),
    localHasCustomizations: v.optional(v.boolean()),
    lastSyncedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Unauthenticated: must be signed in to sync profile.");
    }
    return handleSyncProfile(ctx, userId, args);
  },
});
