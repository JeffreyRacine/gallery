export const SCHEMA_VERSION = 1;

function requireObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function requireArray(value, label) {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array`);
  }
  return value;
}

function finiteCount(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative finite number`);
  }
  if (!Number.isSafeInteger(value)) throw new TypeError(`${label} must be an integer`);
  return value;
}

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    return fallback;
  }
  return parsed;
}

function cleanText(value, label, maximumLength) {
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be a string`);
  }
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > maximumLength || /[\u0000-\u001f\u007f]/u.test(cleaned)) {
    throw new TypeError(`${label} is invalid`);
  }
  return cleaned;
}

function cleanPath(value, prefix) {
  const path = cleanText(value, "page path", 300);
  if (!path.startsWith(prefix) || path.includes("?") || path.includes("#")) {
    throw new TypeError("page path is outside the requested site scope");
  }
  return path;
}

function cleanHost(value) {
  if (value === "") {
    return "Direct or unavailable";
  }
  const host = cleanText(value, "referrer host", 255).toLowerCase().replace(/\.$/u, "");
  if (!/^[a-z0-9.-]+$/u.test(host)) {
    throw new TypeError("referrer host is invalid");
  }
  return host;
}


const dimensions = {
  pages: ["requestPath", "pageViews"],
  countries: ["countryName", "visits"],
  referrers: ["refererHost", "visits"]
};

function add(map, key, n) {
  if (n) map.set(key, (map.get(key) || 0) + n);
}

// Discard cross-dimension combinations before storage. Never retain query strings.
export function collectDay(payload, prefixes, from, until) {
  const accounts = payload?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) throw new Error("Expected one analytics account");
  const day = { from, until, sampleInterval: 1, sites: {} };
  for (const prefix of prefixes) {
    const site = { visits: 0, pageViews: 0 };
    day.sites[prefix] = site;
    const checks = [];
    for (const [table, [key, metric]] of Object.entries(dimensions)) {
      const rows = requireArray(accounts[0][table], table);
      if (rows.length >= 5000) throw new Error("Daily analytics group limit reached");
      const counts = new Map();
      let visits = 0;
      for (const row of rows) {
        const path = row.dimensions.requestPath;
        if (typeof path !== "string") throw new Error("Missing request path");
        if (!path.startsWith(prefix)) continue;
        const interval = row.avg?.sampleInterval;
        if (!Number.isFinite(interval) || interval < 1) throw new Error("Missing sampling interval");
        day.sampleInterval = Math.max(day.sampleInterval, interval);
        const n = finiteCount(row.count, "page views");
        const v = finiteCount(row.sum?.visits, "visits");
        if (v > n) throw new Error("Visits exceed views");
        visits += v;
        if (table === "pages") {
          site.pageViews += n;
          site.visits += v;
        }
        let label = row.dimensions[key];
        try {
          if (table === "pages") {
            label = cleanPath(path.split(/[?#]/u)[0], prefix);
            if (label === prefix + "index.html") label = prefix;
          } else if (table === "referrers") {
            label = cleanHost(label);
          } else {
            label = cleanText(label, "country", 100);
          }
        } catch {
          continue;
        }
        add(counts, label, metric === "pageViews" ? n : v);
      }
      checks.push(visits);
      site[table] = [...counts];
    }
    site.consistent = checks.every(n => n === site.visits);
  }
  if (day.sampleInterval === 1 && Object.values(day.sites).some(site => !site.consistent)) {
    throw new Error("Daily visit totals disagree across dimensions");
  }
  return day;
}

// Combine disjoint observations or private monthly aggregates before ranking.
export function aggregate(parts, prefix, now) {
  const coverage = [];
  const totals = { visits: 0, pageViews: 0 };
  const tables = { pages: new Map(), countries: new Map(), referrers: new Map() };
  for (const part of parts) {
    if (part.sampleInterval !== 1) throw new Error("Sampled observations");
    for (const { from, until } of part.coverage ?? [part]) {
      if (!(Date.parse(from) < Date.parse(until) && Date.parse(until) <= now.getTime())) {
        throw new Error("Invalid observation window");
      }
      const prior = coverage.at(-1);
      if (prior && prior.until > from) throw new Error("Overlapping daily records");
      if (prior?.until === from) prior.until = until;
      else coverage.push({ from, until });
    }
    const site = part.sites[prefix];
    for (const key of Object.keys(totals)) totals[key] += finiteCount(site[key], key);
    for (const [key, table] of Object.entries(tables)) {
      for (const [label, n] of site[key]) add(table, label, finiteCount(n, key));
    }
  }
  return { coverage, site: { ...totals, ...Object.fromEntries(
    Object.entries(tables).map(([key, table]) => [key, [...table]])
  ) } };
}

function ranked({ coverage, site }, env) {
  const minimum = boundedInteger(env.MIN_PUBLIC_COUNT, 5, 5, 1000);
  const limit = boundedInteger(env.TOP_LIMIT, 25, 1, 25);
  const top = (table, key, metric) => [...table]
    .filter(([, n]) => n >= minimum)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, limit)
    .map(([label, n]) => ({ [key]: label, [metric]: n }));
  const topPages = top(site.pages, "path", "pageViews");
  return {
    coverage, topPages,
    otherPageViews: site.pageViews - topPages.reduce((n, row) => n + row.pageViews, 0),
    topCountries: top(site.countries, "country", "visits"),
    topReferrers: top(site.referrers, "host", "visits")
  };
}

export function summarize(days, prefix, env, now, months = days) {
  const midnight = Date.parse(now.toISOString().slice(0, 10));
  const recent = n => days.filter(day => Date.parse(day.from) >= midnight - (n - 1) * 86400000);
  const week = aggregate(recent(7), prefix, now);
  const month = aggregate(recent(30), prefix, now);
  const history = aggregate(months, prefix, now);
  const counts = ({ site }) => ({ visits: site.visits, pageViews: site.pageViews });
  if (month.coverage.at(-1)?.until !== now.toISOString()) throw new Error("Missing current observations");
  return validateSummary({
    schemaVersion: SCHEMA_VERSION, generatedAt: now.toISOString(), status: "current",
    totals: { last7Days: counts(week), last30Days: counts(month), allTime: counts(history) },
    ...ranked(month, env),
    allTime: ranked(history, env),
    sampling: { applied: false, sampleInterval: 1 }
  });
}

function validateMetricPair(value, label) {
  const pair = requireObject(value, label);
  finiteCount(pair.visits, `${label}.visits`);
  finiteCount(pair.pageViews, `${label}.pageViews`);
}

function validateRows(value, label, key, metric) {
  const rows = requireArray(value, label);
  rows.forEach((row, index) => {
    const current = requireObject(row, `${label}[${index}]`);
    cleanText(current[key], `${label}[${index}].${key}`, 300);
    finiteCount(current[metric], `${label}[${index}].${metric}`);
  });
}

export function validateSummary(value) {
  const summary = requireObject(value, "summary");
  if (summary.schemaVersion !== SCHEMA_VERSION) {
    throw new TypeError("summary schema version is unsupported");
  }
  if (!Number.isFinite(Date.parse(summary.generatedAt))) {
    throw new TypeError("summary generatedAt must be an ISO timestamp");
  }
  if (summary.status !== "current" && summary.status !== "stale") {
    throw new TypeError("summary status is unsupported");
  }
  const totals = requireObject(summary.totals, "summary.totals");
  validateMetricPair(totals.last7Days, "summary.totals.last7Days");
  validateMetricPair(totals.last30Days, "summary.totals.last30Days");
  validateRows(summary.topPages, "summary.topPages", "path", "pageViews");
  validateRows(summary.topCountries, "summary.topCountries", "country", "visits");
  validateRows(summary.topReferrers, "summary.topReferrers", "host", "visits");
  const sampling = requireObject(summary.sampling, "summary.sampling");
  if (typeof sampling.applied !== "boolean") {
    throw new TypeError("summary.sampling.applied must be boolean");
  }
  if (typeof sampling.sampleInterval !== "number" || !Number.isFinite(sampling.sampleInterval) || sampling.sampleInterval < 1) {
    throw new TypeError("summary.sampling.sampleInterval must be at least one");
  }
  if (summary.coverage) {
    finiteCount(summary.otherPageViews, "otherPageViews");
    const shown = summary.topPages.reduce((n, row) => n + row.pageViews, 0);
    if (shown + summary.otherPageViews !== totals.last30Days.pageViews) {
      throw new Error("Page table does not reconcile");
    }
  }
  if (summary.allTime || totals.allTime) {
    validateMetricPair(totals.allTime, "totals.allTime");
    const history = requireObject(summary.allTime, "allTime");
    validateRows(history.topPages, "allTime.topPages", "path", "pageViews");
    validateRows(history.topCountries, "allTime.topCountries", "country", "visits");
    validateRows(history.topReferrers, "allTime.topReferrers", "host", "visits");
    const other = finiteCount(history.otherPageViews, "allTime.otherPageViews");
    if (history.topPages.reduce((n, row) => n + row.pageViews, other) !== totals.allTime.pageViews
        || totals.allTime.pageViews < totals.last30Days.pageViews
        || totals.allTime.visits < totals.last30Days.visits
        || history.coverage.at(-1)?.until !== summary.generatedAt) {
      throw new Error("Historical totals or coverage do not reconcile");
    }
  }
  return summary;
}
