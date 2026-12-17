import { aggregate, collectDay, summarize, validateSummary } from "./schema.js";
import { validatePackageReach } from "./package-reach-schema.js";
import { calendarWindows, counts } from "./calendar.js";

const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const SNAPSHOT_KEY = "gallery-analytics:summary:v1";
const RESEARCH_SNAPSHOT_KEY = "research-analytics:summary:v1";
const PACKAGE_REACH_KEY = "gallery-analytics:package-reach:v1";
const REQUEST_TIMEOUT_MS = 15000;
const MAX_INGEST_BYTES = 20000;

export const DAILY_QUERY = `
query DailyAnalytics(
  $accountTag: string!
  $siteTag: string!
  $requestHost: string!
  $since: Time!
  $until: Time!
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      pages: rumPageloadEventsAdaptiveGroups(
        limit: 5000
        filter: {
          siteTag: $siteTag
          requestHost: $requestHost
          bot: 0
          datetime_geq: $since
          datetime_lt: $until
        }
      ) {
        count
        dimensions { requestPath }
        sum { visits }
        avg { sampleInterval }
      }
      countries: rumPageloadEventsAdaptiveGroups(
        limit: 5000
        filter: {
          siteTag: $siteTag
          requestHost: $requestHost
          bot: 0
          datetime_geq: $since
          datetime_lt: $until
        }
      ) {
        count
        dimensions { requestPath countryName }
        sum { visits }
        avg { sampleInterval }
      }
      referrers: rumPageloadEventsAdaptiveGroups(
        limit: 5000
        filter: {
          siteTag: $siteTag
          requestHost: $requestHost
          bot: 0
          datetime_geq: $since
          datetime_lt: $until
        }
      ) {
        count
        dimensions { requestPath refererHost }
        sum { visits }
        avg { sampleInterval }
      }
    }
  }
}`;

function requiredText(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${label} is required`);
  }
  return value.trim();
}

function requiredTag(value, label) {
  const tag = requiredText(value, label);
  if (!/^[a-f0-9]{32}$/u.test(tag)) {
    throw new TypeError(`${label} must be a 32-character hexadecimal tag`);
  }
  return tag;
}

function allowedOrigins(env) {
  const configured = [env.GALLERY_ORIGIN, ...(env.LOCAL_ORIGINS || "").split(",")];
  return new Set(configured.map((value) => value.trim()).filter(Boolean));
}

function responseHeaders(request, env, cacheControl = "public, max-age=900, s-maxage=21600") {
  const headers = new Headers({
    "Cache-Control": cacheControl,
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Content-Type": "application/json; charset=utf-8",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY"
  });
  const origin = request.headers.get("Origin");
  if (origin && allowedOrigins(env).has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type");
  }
  headers.set("Vary", "Origin");
  return headers;
}

function jsonResponse(request, env, body, status = 200, cacheControl) {
  return new Response(`${JSON.stringify(body)}\n`, {
    status,
    headers: responseHeaders(request, env, cacheControl)
  });
}

function staleAfterMilliseconds(env) {
  const hours = Number.parseInt(env.STALE_AFTER_HOURS || "12", 10);
  return (Number.isInteger(hours) && hours >= 6 && hours <= 168 ? hours : 12) * 60 * 60 * 1000;
}

function packageStaleAfterMilliseconds(env) {
  const hours = Number.parseInt(env.PACKAGE_STALE_AFTER_HOURS || "48", 10);
  return (Number.isInteger(hours) && hours >= 24 && hours <= 168 ? hours : 48) * 60 * 60 * 1000;
}

function publicSnapshot(snapshot, env, now) {
  const checked = validateSummary(snapshot);
  const age = now.getTime() - Date.parse(checked.generatedAt);
  return validateSummary({
    ...checked,
    status: age > staleAfterMilliseconds(env) ? "stale" : "current"
  });
}

function publicPackageReach(snapshot, env, now) {
  const checked = validatePackageReach(snapshot);
  const age = now.getTime() - Date.parse(checked.generatedAt);
  return validatePackageReach({
    ...checked,
    status: age > packageStaleAfterMilliseconds(env) ? "stale" : "current"
  });
}

async function matchingSecret(candidate, expected) {
  if (typeof candidate !== "string" || typeof expected !== "string"
      || candidate.length < 32 || expected.length < 32) {
    return false;
  }
  const encoder = new TextEncoder();
  const [candidateHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected))
  ]);
  const left = new Uint8Array(candidateHash);
  const right = new Uint8Array(expectedHash);
  let difference = left.length ^ right.length;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

async function ingestAuthorized(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const candidate = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  return matchingSecret(candidate, env.PACKAGE_REACH_INGEST_TOKEN || "");
}

function validateIngestFreshness(snapshot, now) {
  const age = now.getTime() - Date.parse(snapshot.generatedAt);
  const maximumAge = 24 * 60 * 60 * 1000;
  const maximumClockSkew = 10 * 60 * 1000;
  if (age > maximumAge || age < -maximumClockSkew) {
    throw new TypeError("package reach snapshot is not fresh");
  }
}

async function queryDay(env, since, until, fetchImplementation) {
  const accountTag = requiredTag(env.CF_ACCOUNT_TAG, "CF_ACCOUNT_TAG");
  const siteTag = requiredTag(env.CF_SITE_TAG, "CF_SITE_TAG");
  const requestHost = requiredText(env.GALLERY_HOST, "GALLERY_HOST");
  const token = requiredText(env.CF_ANALYTICS_API_TOKEN, "CF_ANALYTICS_API_TOKEN");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetchImplementation(GRAPHQL_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        query: DAILY_QUERY,
        variables: {
          accountTag,
          siteTag,
          requestHost,
          since, until
        }
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`Cloudflare Analytics returned HTTP ${response.status}`);
    }

    const payload = await response.json();
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      throw new Error("Cloudflare Analytics returned a GraphQL error");
    }
    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

const DAY = 86400000;
const FIRST = Date.parse("2026-11-21");
const iso = ms => new Date(ms).toISOString();
const dayKey = ms => "traffic:day:v1:" + iso(ms).slice(0, 10);

const observed = record => record?.observed ? [record.observed] : (record?.segments || []);

// Rebuild months touched by the rolling window, including their earlier days.
// Older months are immutable and can be reconstructed from the daily records.
async function monthlyHistory(kv, records, prefixes, now) {
  const firstRecent = Math.min(...records.keys());
  const months = [];
  for (let t = FIRST; t <= now.getTime();) {
    const date = new Date(t);
    const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    months.push({ start: t, end, key: "traffic:month:v1:" + iso(t).slice(0, 7) });
    t = end;
  }
  const history = [];
  // Workers KV accepts at most 100 keys per bulk read.
  for (let i = 0; i < months.length; i += 100) {
    const batch = months.slice(i, i + 100);
    const stored = await kv.get(batch.map(m => m.key), "json");
    for (const { start, end, key } of batch) {
      const previous = stored.get(key);
      if (end <= firstRecent && previous?.closed) {
        history.push(previous);
        continue;
      }
      const days = [];
      for (let t = start; t < end && t <= now.getTime(); t += DAY) days.push(t);
      const missing = days.filter(t => !records.has(t)).map(dayKey);
      const older = missing.length ? await kv.get(missing, "json") : null;
      const parts = days.flatMap(t => observed(records.has(t) ? records.get(t) : older.get(dayKey(t))));
      const month = { closed: end <= firstRecent, sampleInterval: 1, coverage: [], sites: {} };
      for (const prefix of prefixes) {
        const { coverage, site } = aggregate(parts, prefix, now);
        month.coverage = coverage;
        month.sites[prefix] = site;
      }
      const encoded = JSON.stringify(month);
      if (encoded !== JSON.stringify(previous)) await kv.put(key, encoded);
      history.push(month);
    }
  }
  return history;
}

// One private record per UTC date. Re-read recent days for late arrivals,
// replacing (never adding to) that date. Keep estimates out of public totals.
export async function refreshTraffic(env, now = new Date(), fetchImplementation = fetch) {
  const kv = env.GALLERY_ANALYTICS_CACHE;
  const prefixes = [env.GALLERY_PATH_PREFIX || "/gallery/", env.RESEARCH_PATH_PREFIX || "/research/"];
  const end = now.getTime();
  const today = Date.parse(iso(end).slice(0, 10));
  const dates = Array.from({ length: 30 }, (_, i) => today - i * DAY).filter(t => t >= FIRST);
  const stored = await kv.get(dates.map(dayKey), "json");
  const records = new Map(dates.map(t => [t, stored.get(dayKey(t))]));
  const read = async (from, until) => collectDay(
    await queryDay(env, iso(from), iso(until), fetchImplementation), prefixes, iso(from), iso(until)
  );
  // Protect the expiring edge first. Bound cold starts to the Free subrequest budget.
  const edge = today - 7 * DAY;
  const order = [...new Set([edge, ...dates])].filter(t => records.has(t));
  let attempts = 0;
  const failures = [];
  for (const t of order) {
    const previous = records.get(t);
    if (previous && t <= edge) continue;
    if (++attempts > 17) break;
    const until = Math.min(t + DAY, end);
    try {
      const full = await read(t, until);
      const record = {};
      const hasData = Object.values(full.sites).some(site => site.pageViews > 0);
      if (full.sampleInterval === 1 && (t > edge || hasData)) {
        record.observed = full;
      } else {
        record.excluded = {
          reason: full.sampleInterval > 1 ? "sampled" : "older-empty",
          sampleInterval: full.sampleInterval,
          totals: Object.fromEntries(prefixes.map(p => {
            const { visits, pageViews } = full.sites[p];
            return [p, { visits, pageViews }];
          }))
        };
        const cutoff = end - 7 * DAY + 120000;
        if (t === edge && cutoff < until) {
          const tail = await read(cutoff, until);
          if (tail.sampleInterval === 1) record.observed = tail;
        }
      }
      // Sampling can change between identical queries. Keep the complete
      // unsampled date rather than degrading it or blocking newer dates.
      if (previous?.observed && !record.observed) {
        if (previous.observed.until === iso(until) && t < today) continue;
        throw new Error("Refusing a sampled replacement");
      }
      if (record.observed && previous?.observed?.until > record.observed.until) {
        throw new Error("Refusing an older replacement");
      }
      await kv.put(dayKey(t), JSON.stringify(record));
      records.set(t, record);
    } catch (error) {
      failures.push(dayKey(t) + ": " + error.message);
    }
  }
  if (failures.length) throw new Error(failures.join("; "));
  // Retry previously excluded historical dates once in smaller windows.
  // Outside retention, an empty result does not establish zero traffic.
  // Use only disjoint, nonempty, unsampled intervals and never mix them
  // with a daily estimate. Leave room for the two public KV writes.
  let budget = Math.min(2, Math.floor((38 - 2 * attempts) / 5));
  for (const t of dates) {
    const record = records.get(t);
    if (!budget || t >= edge || !record?.excluded || record.observed || record.segments) continue;
    budget--;
    const segments = [];
    const intervals = [];
    for (let start = t; start < t + DAY; start += DAY / 4) {
      const part = await read(start, start + DAY / 4);
      const nonempty = Object.values(part.sites).some(site => site.pageViews > 0);
      intervals.push(nonempty ? part.sampleInterval : null);
      if (nonempty && part.sampleInterval === 1) segments.push(part);
    }
    const updated = { ...record, segments, intervals };
    await kv.put(dayKey(t), JSON.stringify(updated));
    records.set(t, updated);
  }
  const days = dates.reverse().flatMap(t => observed(records.get(t)));
  const months = await monthlyHistory(kv, records, prefixes, now);
  const summaries = prefixes.map(prefix => summarize(days, prefix, env, now, months));
  await kv.put(SNAPSHOT_KEY, JSON.stringify(summaries[0]));
  await kv.put(RESEARCH_SNAPSHOT_KEY, JSON.stringify(summaries[1]));
  return summaries;
}

export async function loadSnapshot(env) {
  if (!env.GALLERY_ANALYTICS_CACHE || typeof env.GALLERY_ANALYTICS_CACHE.get !== "function") {
    throw new TypeError("GALLERY_ANALYTICS_CACHE binding is required");
  }
  const stored = await env.GALLERY_ANALYTICS_CACHE.get(SNAPSHOT_KEY);
  if (stored === null || stored === undefined) {
    return null;
  }
  return validateSummary(JSON.parse(stored));
}

export async function loadResearchSnapshot(env) {
  if (!env.GALLERY_ANALYTICS_CACHE || typeof env.GALLERY_ANALYTICS_CACHE.get !== "function") {
    throw new TypeError("GALLERY_ANALYTICS_CACHE binding is required");
  }
  const stored = await env.GALLERY_ANALYTICS_CACHE.get(RESEARCH_SNAPSHOT_KEY);
  if (stored === null || stored === undefined) {
    return null;
  }
  return validateSummary(JSON.parse(stored));
}

// Only the backup route reads month records. Do not expose their private tables.
async function loadCalendar(env, now) {
  const [gallery, research] = await Promise.all([loadSnapshot(env), loadResearchSnapshot(env)]);
  const { generatedAt, allTime } = gallery;
  if (generatedAt !== research.generatedAt ||
      JSON.stringify(allTime.coverage) !== JSON.stringify(research.allTime.coverage)) {
    throw new Error("Site summaries are out of sync");
  }
  const sites = [
    ["gallery", env.GALLERY_PATH_PREFIX || "/gallery/", gallery],
    ["research", env.RESEARCH_PATH_PREFIX || "/research/", research]
  ];
  const windows = calendarWindows(allTime.coverage, generatedAt);
  const months = [];
  for (let i = 0; i < windows.length; i += 100) {
    const batch = windows.slice(i, i + 100);
    const keys = batch.map(w => "traffic:month:v1:" + w.month);
    const stored = await env.GALLERY_ANALYTICS_CACHE.get(keys, "json");
    for (const [j, window] of batch.entries()) {
      const record = stored.get(keys[j]);
      if (record?.sampleInterval !== 1 ||
          JSON.stringify(record.coverage) !== JSON.stringify(window.coverage)) {
        throw new Error("Month and summary coverage differ");
      }
      const row = { ...window };
      for (const [name, prefix] of sites) {
        const totals = counts(record.sites[prefix]);
        if (!window.coverage.length && totals.pageViews) throw new Error("Counts without coverage");
        row[name] = window.coverage.length ? totals : null;
      }
      months.push(row);
    }
  }
  // Reconcile including the open month, then omit it from the public response.
  for (const [name, , summary] of sites) {
    for (const field of ["visits", "pageViews"]) {
      const sum = months.reduce((n, row) => n + (row[name]?.[field] ?? 0), 0);
      if (sum !== summary.totals.allTime[field]) throw new Error("Calendar totals disagree");
    }
  }
  months.pop();
  return { schemaVersion: 1, generatedAt, status: publicSnapshot(gallery, env, now).status, months };
}

export async function loadPackageReach(env) {
  if (!env.GALLERY_ANALYTICS_CACHE || typeof env.GALLERY_ANALYTICS_CACHE.get !== "function") {
    throw new TypeError("GALLERY_ANALYTICS_CACHE binding is required");
  }
  const stored = await env.GALLERY_ANALYTICS_CACHE.get(PACKAGE_REACH_KEY);
  if (stored === null || stored === undefined) {
    return null;
  }
  return validatePackageReach(JSON.parse(stored));
}

export async function ingestPackageReach(request, env, now = new Date()) {
  if (!await ingestAuthorized(request, env)) {
    return jsonResponse(request, env, { error: "Not authorized" }, 401, "no-store");
  }
  if (!env.GALLERY_ANALYTICS_CACHE || typeof env.GALLERY_ANALYTICS_CACHE.put !== "function") {
    return jsonResponse(request, env, { error: "Package reach storage is unavailable" }, 503, "no-store");
  }
  const body = await request.text();
  if (body.length > MAX_INGEST_BYTES) {
    return jsonResponse(request, env, { error: "Payload too large" }, 413, "no-store");
  }

  try {
    const snapshot = validatePackageReach(JSON.parse(body));
    validateIngestFreshness(snapshot, now);
    await env.GALLERY_ANALYTICS_CACHE.put(PACKAGE_REACH_KEY, JSON.stringify(snapshot));
    return jsonResponse(request, env, {
      stored: true,
      generatedAt: snapshot.generatedAt
    }, 200, "no-store");
  } catch {
    return jsonResponse(request, env, { error: "Package reach snapshot is invalid" }, 400, "no-store");
  }
}

export async function handleRequest(request, env, now = new Date()) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    const origin = request.headers.get("Origin");
    if (!origin || !allowedOrigins(env).has(origin)) {
      return jsonResponse(request, env, { error: "Origin not allowed" }, 403, "no-store");
    }
    return new Response(null, { status: 204, headers: responseHeaders(request, env, "no-store") });
  }

  const knownPath = url.pathname === "/v1/summary"
    || url.pathname === "/v1/research-summary"
    || url.pathname === "/v1/calendar"
    || url.pathname === "/v1/package-reach";
  if (!knownPath) {
    return jsonResponse(request, env, { error: "Not found" }, 404, "no-store");
  }
  if (url.pathname === "/v1/package-reach" && request.method === "PUT") {
    return ingestPackageReach(request, env, now);
  }
  if (request.method !== "GET") {
    return jsonResponse(request, env, { error: "Method not allowed" }, 405, "no-store");
  }

  try {
    if (url.pathname === "/v1/calendar") {
      return jsonResponse(request, env, await loadCalendar(env, now));
    }
    if (url.pathname === "/v1/package-reach") {
      const packageReach = await loadPackageReach(env);
      if (!packageReach) {
        return jsonResponse(request, env, { error: "Package reach summary is not available yet" }, 503, "no-store");
      }
      return jsonResponse(request, env, publicPackageReach(packageReach, env, now));
    }
    if (url.pathname === "/v1/research-summary") {
      const researchSnapshot = await loadResearchSnapshot(env);
      if (!researchSnapshot) {
        return jsonResponse(request, env, { error: "Research usage summary is not available yet" }, 503, "no-store");
      }
      return jsonResponse(request, env, publicSnapshot(researchSnapshot, env, now));
    }
    const snapshot = await loadSnapshot(env);
    if (!snapshot) {
      return jsonResponse(request, env, { error: "Usage summary is not available yet" }, 503, "no-store");
    }
    return jsonResponse(request, env, publicSnapshot(snapshot, env, now));
  } catch {
    return jsonResponse(request, env, { error: "Usage summary is temporarily unavailable" }, 503, "no-store");
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
  async scheduled(_controller, env) {
    await refreshTraffic(env);
  }
};
