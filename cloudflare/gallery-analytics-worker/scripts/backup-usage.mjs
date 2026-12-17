import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validateSummary } from "../src/schema.js";
import { calendarWindows, counts } from "../src/calendar.js";

const base = "https://gallery-analytics.gallery-analytics-worker.workers.dev/v1/";

// Copy only published cumulative fields. Do not archive arbitrary response data.
function published(report, unranked) {
  validateSummary(report);
  assert.equal(report.status, "current");
  assert.equal(report.sampling.applied, false);
  assert.equal(report.sampling.sampleInterval, 1);
  const { topPages, topCountries, topReferrers } = report.allTime;
  const { visits, pageViews } = report.totals.allTime;
  const pages = [];
  let otherPageViews = report.allTime.otherPageViews;
  for (const row of topPages) {
    if (row.path === unranked) otherPageViews += row.pageViews;
    else pages.push({ path: row.path, pageViews: row.pageViews });
  }
  return {
    visits, pageViews,
    topPages: pages, otherPageViews,
    topCountries: topCountries.map(({ country, visits }) => ({ country, visits })),
    topReferrers: topReferrers.map(({ host, visits }) => ({ host, visits }))
  };
}

export function verify(data, month) {
  assert.equal(data.schemaVersion, 1);
  assert.match(month, /^\d{4}-\d{2}$/u);
  assert.equal(data.generatedAt.slice(0, 7), month, "Wrong backup month");
  let end = -Infinity;
  for (const { from, until } of data.coverage) {
    assert(end <= Date.parse(from) && Date.parse(from) < Date.parse(until),
      "Invalid or overlapping coverage");
    end = Date.parse(until);
  }
  assert.equal(end, Date.parse(data.generatedAt), "Incomplete coverage at cutoff");
  assert(Date.parse(data.coverage[0].from) <= Date.parse("2026-11-26"), "Missing early history");
  for (const site of ["gallery", "research"]) {
    const s = data[site];
    for (const n of [s.visits, s.pageViews, s.otherPageViews]) {
      assert(Number.isSafeInteger(n) && n >= 0, "Invalid total");
    }
    assert(s.visits <= s.pageViews, "Visits exceed views");
    for (const [rows, label, count] of [
      [s.topPages, "path", "pageViews"],
      [s.topCountries, "country", "visits"],
      [s.topReferrers, "host", "visits"]
    ]) {
      assert(Array.isArray(rows) && rows.length <= 25, "Unexpected table size");
      let sum = 0;
      const seen = new Set();
      for (const row of rows) {
        const name = row[label];
        assert(typeof name === "string" && name.trim() && !seen.has(name), "Invalid label");
        if (label === "path") assert(name.startsWith(`/${site}/`) && !/[?#]/u.test(name), "Invalid page");
        seen.add(name);
        assert(Number.isSafeInteger(row[count]) && row[count] >= 5, "Invalid published count");
        sum += row[count];
      }
      if (label === "path") assert.equal(sum + s.otherPageViews, s.pageViews, "Page totals disagree");
      else assert(sum <= s.visits, "Ranked visits exceed total");
    }
  }
}

export function snapshot(gallery, research, month, now = Date.now()) {
  const { generatedAt } = gallery;
  assert.equal(research.generatedAt, generatedAt, "Different refresh times");
  const age = now - Date.parse(generatedAt);
  assert(age >= -60000 && age <= 12 * 3600000, "Stale or future snapshot");
  assert.deepEqual(gallery.allTime.coverage, research.allTime.coverage, "Different coverage");
  const data = {
    schemaVersion: 1, generatedAt,
    coverage: gallery.allTime.coverage.map(({ from, until }) => ({ from, until })),
    gallery: published(gallery, "/gallery/gallery_usage.html"),
    research: published(research, "/research/site_usage.html")
  };
  verify(data, month);
  return data;
}

// Recreate the expected coverage from the independently fetched cumulative feeds.
// Only stable, calendar-specific fields belong in each immutable month file.
export function calendarFiles(report, data) {
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.status, "current");
  assert.equal(report.generatedAt, data.generatedAt, "Different calendar refresh time");
  const expected = calendarWindows(data.coverage, data.generatedAt).slice(0, -1);
  assert.equal(report.months.length, expected.length, "Missing or extra month");
  const files = expected.map((window, i) => {
    const row = report.months[i];
    assert.equal(row.month, window.month);
    assert.equal(row.complete, window.complete);
    assert.deepEqual(row.coverage, window.coverage);
    const file = { schemaVersion: 1, ...window };
    for (const site of ["gallery", "research"]) {
      if (!window.coverage.length) assert.equal(row[site], null);
      file[site] = window.coverage.length ? counts(row[site]) : null;
    }
    return file;
  });
  for (const site of ["gallery", "research"]) {
    for (const field of ["visits", "pageViews"]) {
      const sum = files.reduce((n, row) => n + (row[site]?.[field] ?? 0), 0);
      assert(sum <= data[site][field], "Monthly counts exceed cumulative total");
    }
  }
  // Manual runs early in the month must not freeze days still being refreshed.
  const stable = new Date(Date.parse(data.generatedAt) - 7 * 86400000).toISOString().slice(0, 7);
  return files.filter(row => row.month < stable);
}

async function download(route) {
  const response = await fetch(base + route, { redirect: "error", signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`${route}: HTTP ${response.status}`);
  return response.json();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , operation, month, target] = process.argv;
  const file = operation === "archive" ? join(target, month + ".json") : target;
  if (operation === "capture" || operation === "archive") {
    const [gallery, research, calendar] = await Promise.all([
      download("summary"), download("research-summary"),
      operation === "archive" ? download("calendar") : null
    ]);
    const data = snapshot(gallery, research, month);
    if (operation === "archive") {
      for (const row of calendarFiles(calendar, data)) {
        const path = join(target, "calendar-" + row.month + ".json");
        writeFileSync(path, JSON.stringify(row, null, 2) + "\n", { flag: "wx" });
        assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), row);
        console.log(row.month, row.complete ? "complete" : "incomplete coverage");
      }
    }
    writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
  } else {
    assert.equal(operation, "verify");
  }
  const saved = JSON.parse(readFileSync(file, "utf8"));
  verify(saved, month);
  console.log(`${saved.generatedAt}: Gallery ${saved.gallery.visits} visits / ${saved.gallery.pageViews} views; Research ${saved.research.visits} visits / ${saved.research.pageViews} views`);
}
