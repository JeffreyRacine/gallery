import assert from "node:assert/strict";
import test from "node:test";

import {
  handleRequest,
  loadPackageReach,
  loadResearchSnapshot,
  loadSnapshot,
  refreshTraffic
} from "../src/index.js";
import { validatePackageReach } from "../src/package-reach-schema.js";
import { collectDay, summarize, validateSummary } from "../src/schema.js";

const generatedAt = new Date("2026-11-21T18:00:00Z");
const ingestToken = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

function group({ count, visits, dimensions = {}, sampleInterval = 1 }) {
  return {
    count,
    sum: { visits },
    avg: { sampleInterval },
    dimensions
  };
}

function payload(interval = 1) {
  const rows = [
    [9, 5, "/gallery/", "CA", "example.org"],
    [4, 2, "/gallery/index.html", "FR", ""],
    [3, 3, "/gallery/small.html?private=yes", "FR", ""],
    [80, 40, "/research/", "US", "research.org"],
    [90, 30, "/gallery-other/", "ES", "other.org"]
  ].map(([count, visits, requestPath, countryName, refererHost]) =>
    group({count, visits, dimensions: { requestPath, countryName, refererHost }, sampleInterval: interval}));
  return { data: { viewer: { accounts: [{pages: rows, countries: rows, referrers: rows}] } } };
}

function once(prefix = "/gallery/") {
  const day = collectDay(payload(), [prefix], "2026-11-21T00:00:00.000Z", generatedAt.toISOString());
  return summarize([day], prefix, {}, generatedAt);
}

function packageReachSnapshot() {
  return {
    schemaVersion: 1,
    generatedAt: generatedAt.toISOString(),
    status: "current",
    sourceThrough: "2026-11-20",
    rankDate: "2026-11-20",
    windows: {
      last30Days: { from: "2026-10-22", to: "2026-11-20" },
      last365Days: { from: "2025-11-21", to: "2026-11-20" }
    },
    packages: [
      {
        package: "np",
        downloads30: 8858,
        downloads365: 118129,
        downloadsOnRankDate: 312,
        dailyRank: 920,
        dailyRankTotal: 18800,
        dailyPercentile: 95.1,
        reverseDependencies: { required: 28, all: 50 }
      },
      {
        package: "npRmpi",
        downloads30: 531,
        downloads365: 3312,
        downloadsOnRankDate: 18,
        dailyRank: 7300,
        dailyRankTotal: 18800,
        dailyPercentile: 61.2,
        reverseDependencies: { required: 0, all: 0 }
      },
      {
        package: "crs",
        downloads30: 7327,
        downloads365: 81993,
        downloadsOnRankDate: 270,
        dailyRank: 1100,
        dailyRankTotal: 18800,
        dailyPercentile: 94.1,
        reverseDependencies: { required: 32, all: 54 }
      }
    ]
  };
}

class MemoryKV {
  constructor(initial = {}) {
    this.values = new Map(Object.entries(initial));
    this.putCount = 0;
  }

  async get(key) {
    if (Array.isArray(key)) return new Map(key.map(k => [k, JSON.parse(this.values.get(k) ?? "null")]));
    return this.values.has(key) ? this.values.get(key) : null;
  }

  async put(key, value) {
    this.putCount += 1;
    this.values.set(key, value);
  }
}

function environment(kv = new MemoryKV()) {
  return {
    CF_ACCOUNT_TAG: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    CF_SITE_TAG: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    CF_ANALYTICS_API_TOKEN: "private-test-token",
    GALLERY_HOST: "jeffreyracine.github.io",
    GALLERY_PATH_PREFIX: "/gallery/",
    RESEARCH_PATH_PREFIX: "/research/",
    GALLERY_ORIGIN: "https://jeffreyracine.github.io",
    LOCAL_ORIGINS: "http://127.0.0.1:8765,http://localhost:8765",
    MIN_PUBLIC_COUNT: "5",
    TOP_LIMIT: "25",
    STALE_AFTER_HOURS: "12",
    PACKAGE_STALE_AFTER_HOURS: "48",
    PACKAGE_REACH_INGEST_TOKEN: ingestToken,
    GALLERY_ANALYTICS_CACHE: kv
  };
}

test("both sites isolate every metric and reconcile small pages", () => {
  const g = once(), r = once("/research/");
  assert.deepEqual(g.totals.last30Days, {visits:10, pageViews:16});
  assert.deepEqual(g.topPages, [{path:"/gallery/",pageViews:13}]);
  assert.equal(g.otherPageViews, 3);
  assert.deepEqual(g.topCountries, [{country:"CA",visits:5},{country:"FR",visits:5}]);
  assert.deepEqual(g.topReferrers.map(x => x.host), ["Direct or unavailable","example.org"]);
  assert.deepEqual(r.totals.last7Days, {visits:40,pageViews:80});
  assert.deepEqual(r.topCountries, [{country:"US",visits:40}]);
  assert.equal(r.otherPageViews, 0);
  assert.throws(() => validateSummary({...g,otherPageViews:2}), /reconcile/);
});

test("backfill isolates sampled days, recovers the edge, and repeated refreshes replace days", async () => {
  const env = environment();
  const now = new Date("2026-12-04T12:00:00Z");
  const fetchDay = async (_, options) => {
    const {query, variables} = JSON.parse(options.body);
    assert.equal(options.headers.Authorization, "Bearer private-test-token");
    assert.equal(variables.requestHost, env.GALLERY_HOST);
    assert.match(query, /requestPath countryName/);
    assert.match(query, /requestPath refererHost/);
    return Response.json(payload(variables.since < "2026-11-27T12:00" ? 10 : 1));
  };
  const [g,r] = await refreshTraffic(env, now, fetchDay);
  assert.deepEqual(g.coverage, [{from:"2026-11-27T12:02:00.000Z",until:now.toISOString()}]);
  assert.deepEqual(g.totals.last7Days,{visits:70,pageViews:112});
  assert.deepEqual(g.totals.last30Days,{visits:80,pageViews:128});
  assert.equal(r.totals.last30Days.pageViews,640);
  assert.deepEqual(g.allTime.coverage, g.coverage);
  assert.deepEqual(g.totals.allTime, g.totals.last30Days);
  assert.equal(g.sampling.applied,false);
  assert.ok(!JSON.stringify([...env.GALLERY_ANALYTICS_CACHE.values]).includes("private=yes"));
  assert.deepEqual(await refreshTraffic(env,now,fetchDay),[g,r]);
  assert.deepEqual(await loadSnapshot(env),g);
  assert.deepEqual(await loadResearchSnapshot(env),r);
  await assert.rejects(refreshTraffic(env,now,async () => Response.json(payload(10))),/sampled replacement/);
  await assert.rejects(refreshTraffic(env,now,async () => Response.json({errors:[{}]})),/GraphQL error/);
  assert.deepEqual(await loadSnapshot(env),g);
});

test("older six-hour recovery includes only unsampled nonempty intervals, once", async () => {
  const env = environment();
  const now = new Date("2026-11-29T12:00Z");
  const read = async (_, options) => {
    const {since,until} = JSON.parse(options.body).variables;
    const old = since.startsWith("2026-11-21");
    const recoverable = old && since.includes("T06:") && until.includes("T12:");
    return Response.json(payload(old && !recoverable ? 10 : 1));
  };
  const [summary] = await refreshTraffic(env,now,read);
  assert.deepEqual(summary.coverage[0], {
    from:"2026-11-21T06:00:00.000Z",until:"2026-11-21T12:00:00.000Z"
  });
  assert.equal(summary.totals.last30Days.pageViews, 9 * 16);
  assert.deepEqual((await refreshTraffic(env,now,read))[0],summary);
});

test("all tables default to 25 qualifying rows and omitted views reconcile", () => {
  const rows = Array.from({ length: 27 }, (_, i) => group({
    count: i + 4, visits: i + 4,
    dimensions: { requestPath: `/gallery/${i}.html`, countryName: `Country ${i}`, refererHost: `site${i}.org` }
  }));
  const account = { pages: rows, countries: rows, referrers: rows };
  const day = collectDay({ data: { viewer: { accounts: [account] } } }, ["/gallery/"],
    "2026-11-21T00:00:00.000Z", generatedAt.toISOString());
  const summary = summarize([day], "/gallery/", {}, generatedAt);
  for (const table of [summary.topPages, summary.topCountries, summary.topReferrers]) {
    assert.equal(table.length, 25);
  }
  assert.equal(summary.otherPageViews, 4 + 5);
});

test("window rollover preserves history and suppression is applied after summation", async () => {
  const env = environment();
  env.TOP_LIMIT = "1";
  const read = async () => Response.json(payload());
  const start = new Date("2026-11-21T12:00Z");
  let result;
  for (let d = 0; d < 32; d++) {
    [result] = await refreshTraffic(env, new Date(+start + d * 86400000), read);
  }
  assert.equal(result.coverage[0].from, "2026-11-23T00:00:00.000Z");
  assert.equal(result.totals.last30Days.pageViews, 480);
  assert.equal(result.totals.last7Days.pageViews, 112);
  assert.equal(result.otherPageViews, 90);
  assert.deepEqual(result.totals.allTime, { visits: 320, pageViews: 512 });
  assert.equal(result.allTime.otherPageViews, 96);
  assert.equal(result.allTime.topPages[0].pageViews, 416);
  assert.equal(result.allTime.coverage[0].from, "2026-11-21T00:00:00.000Z");
  const november = JSON.parse(env.GALLERY_ANALYTICS_CACHE.values.get("traffic:month:v1:2026-11"));
  assert.equal(november.sites["/gallery/"].pageViews, 160);
  assert.equal(november.sites["/research/"].pageViews, 800);
  assert.throws(() => validateSummary({ ...result, allTime: { ...result.allTime, otherPageViews: 0 } }), /reconcile/);
  assert.ok(env.GALLERY_ANALYTICS_CACHE.values.has("traffic:day:v1:2026-11-21"));
});

test("rank and suppress independently for recent and cumulative traffic", async () => {
  const env = environment();
  await refreshTraffic(env, generatedAt, async () => Response.json(payload()));
  const now = new Date("2027-01-15T12:00Z");
  const [g] = await refreshTraffic(env, now, async (_, options) => {
    const data = payload();
    if (!JSON.parse(options.body).variables.since.startsWith("2027-01-15")) {
      data.data.viewer.accounts[0] = { pages: [], countries: [], referrers: [] };
    }
    return Response.json(data);
  });
  assert.equal(g.otherPageViews, 3);
  assert.equal(g.topPages.length, 1);
  assert.equal(g.allTime.otherPageViews, 0);
  assert.deepEqual(g.allTime.topPages[1], { path: "/gallery/small.html", pageViews: 6 });
  assert.equal(g.totals.allTime.pageViews, 32);
});

test("closed months survive rollover, gaps and cache reconstruction without double counting", async () => {
  const env = environment();
  const read = async () => Response.json(payload());
  await refreshTraffic(env, generatedAt, read);
  const now = new Date("2027-01-15T12:00Z");
  // A cold start fills the rolling window over several bounded refreshes.
  await refreshTraffic(env, now, read);
  await refreshTraffic(env, now, read);
  const [g, r] = await refreshTraffic(env, now, read);
  assert.equal(g.allTime.coverage.length, 2);
  assert.equal(g.totals.allTime.pageViews, g.totals.last30Days.pageViews + 16);
  assert.equal(r.totals.allTime.visits, r.totals.last30Days.visits + 40);
  assert.equal(g.allTime.topPages[1].pageViews, g.topPages[1].pageViews + 3);
  assert.deepEqual(await refreshTraffic(env, now, read), [g, r]);
  env.GALLERY_ANALYTICS_CACHE.values.delete("traffic:month:v1:2026-11");
  assert.deepEqual(await refreshTraffic(env, now, read), [g, r]);
});

test("empty, malformed, inconsistent and truncated responses", () => {
  const p = payload(), a = p.data.viewer.accounts[0];
  const collect = () => collectDay(p, ["/gallery/"], "start","end");
  a.pages[0].count = -1;
  assert.throws(collect,/non-negative/);
  a.pages[0].count = 9;
  a.pages = [];
  assert.throws(collect,/disagree/);
  a.countries = Array(5000).fill({});
  assert.throws(collect,/limit/);
  a.countries = a.referrers = [];
  assert.equal(collect().sites["/gallery/"].pageViews,0);
});

test("calendar route reconciles both sites, excludes the open month and never exposes dimensions", async () => {
  const env = environment();
  const now = new Date("2027-01-08T06:17:00Z");
  const read = async (_, options) => {
    const date = JSON.parse(options.body).variables.since;
    return Response.json(payload(date < "2026-11-26" ? 10 : 1));
  };
  for (let t = Date.parse("2026-11-26T06:17:00Z"); t <= +now; t += 86400000) {
    await refreshTraffic(env, new Date(t), read);
  }
  const url = "https://worker.example/v1/calendar";
  const get = () => handleRequest(new Request(url), env, now);
  const kv = env.GALLERY_ANALYTICS_CACHE;
  const writes = kv.putCount;
  const report = await (await get()).json();
  assert.equal(kv.putCount, writes);
  assert.deepEqual(report, {
    schemaVersion: 1, generatedAt: now.toISOString(), status: "current",
    months: [
      { month: "2026-11", complete: false,
        coverage: [{ from: "2026-11-26T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z" }],
        gallery: { visits: 50, pageViews: 80 }, research: { visits: 200, pageViews: 400 } },
      { month: "2026-12", complete: true,
        coverage: [{ from: "2026-12-01T00:00:00.000Z", until: "2027-01-01T00:00:00.000Z" }],
        gallery: { visits: 310, pageViews: 496 }, research: { visits: 1240, pageViews: 2480 } }
    ]
  });
  assert.equal((await handleRequest(new Request(url, { method: "PUT" }), env, now)).status, 405);
  const key = "traffic:month:v1:2026-12";
  const original = kv.values.get(key);
  for (const corrupt of [
    record => record.sites["/research/"].visits++,
    record => record.sites["/gallery/"].pageViews++,
    record => record.coverage.pop(),
    record => record.sampleInterval++
  ]) {
    const record = JSON.parse(original);
    corrupt(record);
    kv.values.set(key, JSON.stringify(record));
    assert.equal((await get()).status, 503);
  }
  kv.values.delete(key);
  assert.equal((await get()).status, 503);
});

test("handleRequest returns a stale last-known-good snapshot", async () => {
  const summary = once();
  const kv = new MemoryKV({ "gallery-analytics:summary:v1": JSON.stringify(summary) });
  const env = environment(kv);
  const request = new Request("https://gallery-analytics.example.workers.dev/v1/summary", {
    headers: { Origin: "https://jeffreyracine.github.io" }
  });

  const response = await handleRequest(request, env, new Date("2026-11-22T12:01:00Z"));
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.status, "stale");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://jeffreyracine.github.io");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
});

test("handleRequest returns the independent Research usage snapshot", async () => {
  const summary = once("/research/");
  const kv = new MemoryKV({ "research-analytics:summary:v1": JSON.stringify(summary) });
  const env = environment(kv);
  const request = new Request(
    "https://gallery-analytics.example.workers.dev/v1/research-summary",
    { headers: { Origin: "https://jeffreyracine.github.io" } }
  );

  const response = await handleRequest(request, env, generatedAt);
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.status, "current");
  assert.deepEqual(payload.totals.last30Days, { visits: 40, pageViews: 80 });
});

test("handleRequest fails closed for missing data and unapproved origins", async () => {
  const env = environment();
  const missing = await handleRequest(
    new Request("https://gallery-analytics.example.workers.dev/v1/summary"),
    env,
    generatedAt
  );
  assert.equal(missing.status, 503);

  const preflight = await handleRequest(new Request(
    "https://gallery-analytics.example.workers.dev/v1/summary",
    { method: "OPTIONS", headers: { Origin: "https://unapproved.example" } }
  ), env, generatedAt);
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers.has("Access-Control-Allow-Origin"), false);
});

test("validateSummary rejects an unsupported public schema", () => {
  assert.throws(() => validateSummary({ schemaVersion: 99 }), /schema version/u);
});

test("validatePackageReach accepts the fixed package contract", () => {
  assert.deepEqual(validatePackageReach(packageReachSnapshot()), packageReachSnapshot());
  const invalid = packageReachSnapshot();
  invalid.packages.reverse();
  assert.throws(() => validatePackageReach(invalid), /unsupported or out of order/u);
  const wrongWindow = packageReachSnapshot();
  wrongWindow.windows.last30Days.from = "2026-10-21";
  assert.throws(() => validatePackageReach(wrongWindow), /fixed rolling window/u);
});

test("package reach ingestion authenticates and stores only valid snapshots", async () => {
  const kv = new MemoryKV();
  const env = environment(kv);
  const endpoint = "https://gallery-analytics.example.workers.dev/v1/package-reach";
  const missingSecretEnv = environment(kv);
  delete missingSecretEnv.PACKAGE_REACH_INGEST_TOKEN;
  const missingSecret = await handleRequest(new Request(endpoint, {
    method: "PUT",
    body: JSON.stringify(packageReachSnapshot())
  }), missingSecretEnv, generatedAt);
  assert.equal(missingSecret.status, 401);
  assert.equal(kv.putCount, 0);

  const unauthorized = await handleRequest(new Request(endpoint, {
    method: "PUT",
    body: JSON.stringify(packageReachSnapshot())
  }), env, generatedAt);
  assert.equal(unauthorized.status, 401);
  assert.equal(kv.putCount, 0);

  const invalid = packageReachSnapshot();
  invalid.packages[0].downloads30 = -1;
  const rejected = await handleRequest(new Request(endpoint, {
    method: "PUT",
    headers: { Authorization: `Bearer ${ingestToken}` },
    body: JSON.stringify(invalid)
  }), env, generatedAt);
  assert.equal(rejected.status, 400);
  assert.equal(kv.putCount, 0);

  const accepted = await handleRequest(new Request(endpoint, {
    method: "PUT",
    headers: { Authorization: `Bearer ${ingestToken}` },
    body: JSON.stringify(packageReachSnapshot())
  }), env, generatedAt);
  assert.equal(accepted.status, 200);
  assert.equal(kv.putCount, 1);
  assert.deepEqual(await loadPackageReach(env), packageReachSnapshot());
});

test("package reach returns a stale last-known-good snapshot independently", async () => {
  const snapshot = packageReachSnapshot();
  const kv = new MemoryKV({
    "gallery-analytics:package-reach:v1": JSON.stringify(snapshot)
  });
  const env = environment(kv);
  const response = await handleRequest(new Request(
    "https://gallery-analytics.example.workers.dev/v1/package-reach",
    { headers: { Origin: "https://jeffreyracine.github.io" } }
  ), env, new Date("2026-11-24T18:01:00Z"));
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.status, "stale");
  assert.equal(payload.packages.length, 3);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://jeffreyracine.github.io");
});

test("package reach ingestion rejects an old snapshot without replacing storage", async () => {
  const snapshot = packageReachSnapshot();
  const kv = new MemoryKV({
    "gallery-analytics:package-reach:v1": JSON.stringify(snapshot)
  });
  const env = environment(kv);
  const request = new Request(
    "https://gallery-analytics.example.workers.dev/v1/package-reach",
    {
      method: "PUT",
      headers: { Authorization: `Bearer ${ingestToken}` },
      body: JSON.stringify(snapshot)
    }
  );
  const response = await handleRequest(request, env, new Date("2026-11-23T18:01:00Z"));
  assert.equal(response.status, 400);
  assert.equal(kv.putCount, 0);
  assert.deepEqual(await loadPackageReach(env), snapshot);
});
