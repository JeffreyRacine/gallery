import assert from "node:assert/strict";
import test from "node:test";
import { calendarFiles, snapshot, verify } from "../scripts/backup-usage.mjs";
import { calendarWindows } from "../src/calendar.js";

const month = "2026-12";
const generatedAt = "2026-12-17T12:17:00.000Z";
const now = Date.parse(generatedAt);
const coverage = [{ from: "2026-11-26T00:00:00.000Z", until: generatedAt }];

function report(prefix, unranked) {
  const totals = { visits: 8, pageViews: 14 };
  const tables = {
    topPages: [{ path: prefix, pageViews: 6 }, { path: prefix + unranked, pageViews: 5 }],
    otherPageViews: 3, topCountries: [{ country: "CA", visits: 6 }], topReferrers: []
  };
  return {
    schemaVersion: 1, generatedAt, status: "current", coverage, ...tables,
    totals: { last7Days: totals, last30Days: totals, allTime: totals },
    sampling: { applied: false, sampleInterval: 1 },
    allTime: { ...tables, coverage, unexpected: "do not archive" }
  };
}

const gallery = report("/gallery/", "gallery_usage.html");
const research = report("/research/", "site_usage.html");

test("only cumulative public fields are saved, with the usage pages folded into Other", () => {
  const data = snapshot(gallery, research, month, now);
  for (const site of ["gallery", "research"]) {
    assert.equal(data[site].otherPageViews, 8);
    assert.deepEqual(data[site].topPages, [{ path: `/${site}/`, pageViews: 6 }]);
    assert.equal(data[site].unexpected, undefined);
  }
  verify(JSON.parse(JSON.stringify(data)), month);
  data.gallery.pageViews++;
  assert.throws(() => verify(data, month), /Page totals/);
});

test("reject stale, sampled, mismatched, truncated or cross-site reports", () => {
  assert.throws(() => snapshot(gallery, research, month, now + 13 * 3600000), /Stale/);
  assert.throws(() => snapshot(gallery, { ...research, generatedAt: "2026-12-17" }, month, now));
  assert.throws(() => snapshot(gallery, gallery, month, now), /Invalid page/);
  assert.throws(() => snapshot(gallery, research, "2027-01", now), /Wrong backup month/);
  const sampled = structuredClone(research);
  sampled.sampling.applied = true;
  assert.throws(() => snapshot(gallery, sampled, month, now));
  const pair = structuredClone([gallery, research]);
  pair[0].allTime.coverage[0].from = "2026-12-01T00:00:00.000Z";
  assert.throws(() => snapshot(...pair, month, now), /Missing early history/);
});

test("calendar files distinguish partial, missing and observed zero months across a year boundary", () => {
  const data = snapshot(gallery, research, month, now);
  data.generatedAt = "2027-02-08T00:00:00.000Z";
  data.coverage = [
    { from: coverage[0].from, until: "2026-12-01T00:00:00.000Z" },
    { from: "2027-01-01T00:00:00.000Z", until: data.generatedAt }
  ];
  const windows = calendarWindows(data.coverage, data.generatedAt);
  const zero = { visits: 0, pageViews: 0 };
  const report = {
    schemaVersion: 1, status: "current", generatedAt: data.generatedAt,
    months: [
      { ...windows[0], gallery: { visits: 3, pageViews: 6, private: true }, research: zero },
      { ...windows[1], gallery: null, research: null },
      { ...windows[2], gallery: zero, research: zero }
    ]
  };
  const files = calendarFiles(report, data);
  assert.deepEqual(files.map(row => [row.month, row.complete, row.gallery]), [
    ["2026-11", false, { visits: 3, pageViews: 6 }],
    ["2026-12", false, null],
    ["2027-01", true, zero]
  ]);
  assert.throws(() => calendarFiles({ ...report, months: report.months.slice(1) }, data));
  assert.throws(() => calendarFiles({ ...report, generatedAt }, data));
  data.generatedAt = report.generatedAt = "2027-02-07T23:59:59.000Z";
  assert.equal(calendarFiles(report, data).length, 2);
  report.months[0].gallery.pageViews = 20;
  assert.throws(() => calendarFiles(report, data), /exceed/);
});

test("leap February and internal coverage gaps are classified by UTC boundaries", () => {
  const until = "2028-04-09T06:17:00.000Z";
  const windows = calendarWindows([
    { from: "2028-02-01T00:00:00.000Z", until: "2028-03-08T00:00:00.000Z" },
    { from: "2028-03-09T00:00:00.000Z", until }
  ], until);
  assert.deepEqual(windows.map(w => [w.month, w.complete, w.coverage.length]), [
    ["2028-02", true, 1], ["2028-03", false, 2], ["2028-04", false, 1]
  ]);
});
