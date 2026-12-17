# Gallery analytics Worker

This Worker exposes privacy-preserving Gallery and Research traffic summaries,
plus a shared package-reach summary. Cloudflare Web Analytics supplies the
traffic data. A daily GitHub workflow uses `packageRank`, `cranlogs`, and
current CRAN metadata to publish a separate package snapshot. Workers KV holds private daily aggregates and the latest public summaries.

Public endpoints:

```text
https://gallery-analytics.gallery-analytics-worker.workers.dev/v1/summary
https://gallery-analytics.gallery-analytics-worker.workers.dev/v1/research-summary
https://gallery-analytics.gallery-analytics-worker.workers.dev/v1/calendar
https://gallery-analytics.gallery-analytics-worker.workers.dev/v1/package-reach
```

## Safety contract

- The public API exposes `GET /v1/summary`, `GET /v1/research-summary`,
  `GET /v1/calendar`, and `GET /v1/package-reach`.
- Query the shared beacon by UTC date. Restrict every metric to its site path
  before aggregating. Store page, country and referrer counts separately,
  not combinations of these dimensions or individual events.
- Private keys `traffic:day:v1:YYYY-MM-DD` persist after they leave the public
  windows. Replace recent dates on refresh to pick up late arrivals; never
  sum repeated snapshots. Earlier sampled estimates are kept separately as
  excluded totals, never used to name countries or referrers.
- Private `traffic:month:v1:YYYY-MM` records combine the daily observations
  before suppression or ranking. Rebuild months that intersect the rolling
  window, then rebuild once more when they close. Missing months can be
  reconstructed from the daily keys. Keep both sets of keys indefinitely.
- The public `totals.allTime` and `allTime` tables combine those months.
  Never sum rolling snapshots or add the rolling window to the monthly totals.
  Coverage begins at the first unsampled interval, not the installation date.
  Missing intervals remain gaps. The calendar route publishes only coverage
  and site-wide visit and page-view totals for elapsed UTC months. It checks
  the underlying months, including the open month, against both cumulative
  reports. Daily records and monthly breakdowns by dimension stay private.
- The two rolling windows use today (partial) and the preceding 6 or 29 UTC
  dates. `coverage` gives the actual half-open intervals represented in the
  30-day window; `allTime.coverage` describes the cumulative figures. Gaps are
  not zeroes. The initial recovery tries each date
  back to tracking inception within the window and the still-retained part
  of the boundary date when a full day is sampled. For older excluded dates,
  try four six-hour intervals once, at most two dates per refresh. Only
  nonempty intervals reporting a sampling interval of one enter the summary;
  outside retention an empty response is not proof of zero traffic.
- Publish up to 25 entries per table after applying the five-observation
  threshold to the combined unsampled counts. `otherPageViews` includes
  suppressed, unlisted and unlabelled pages. Check that it and the named
  pages sum to the longer-window total. Do not treat visits as unique users.
- If a query fails or hits the row limit, retain prior public results and
  retry on the next scheduled refresh. Successful private dates survive a
  failed run. A fresh but sampled replacement cannot displace a previously
  observed complete date. Check freshness and coverage on both endpoints
  after deployment. The two KV writes propagate independently.
- Analytics and package-ingest credentials are secrets and must never enter
  this repository.
- A failed refresh leaves the last valid KV snapshot unchanged.
- Package ingestion accepts only the three tracked packages, a fresh timestamp,
  fixed rolling windows, and bounded non-negative metrics.
- The Worker is intended for the Cloudflare Workers Free plan.

## Local checks

```sh
pnpm install
pnpm run check
pnpm exec wrangler deploy --dry-run
```

The tests use mocked GraphQL and KV responses; they require no Cloudflare
credentials.

## One-time Cloudflare setup

1. Add `jeffreyracine.github.io` as a Web Analytics site and retain its public
   site tag and beacon token.
2. Create an API token with only `Account Analytics: Read` for the account.
3. Authenticate Wrangler interactively:

   ```sh
   pnpm exec wrangler login
   ```

4. Replace `CF_ACCOUNT_TAG` and `CF_SITE_TAG` in `wrangler.jsonc`.
5. Create and bind the KV namespace:

   ```sh
   pnpm exec wrangler kv namespace create gallery-analytics-cache \
     --binding GALLERY_ANALYTICS_CACHE --update-config
   ```

6. Store the API token through Wrangler's private prompt:

   ```sh
   pnpm exec wrangler secret put CF_ANALYTICS_API_TOKEN
   ```

7. Generate a separate random package-ingest token and store the same value as
   the Worker secret `PACKAGE_REACH_INGEST_TOKEN` and the GitHub Actions secret
   `PACKAGE_REACH_INGEST_TOKEN`. Do not reuse the Cloudflare API token.
8. Deploy:

   ```sh
   pnpm run deploy
   ```

The first traffic snapshot appears after the first successful scheduled Worker
refresh. A shared site tag is valid because the two GitHub Pages sites have the
same browser origin; the Worker separates their paths before publishing either
summary. Package reach is refreshed by `.github/workflows/package-reach.yml`
each day at 18:41 UTC, after the daily CRAN log is normally available, and can
also be run manually. Neither update requires a Quarto render. Cron changes can
take up to 15 minutes to propagate.

## Verification

After the first scheduled event, check:

```sh
curl -fsS https://gallery-analytics.gallery-analytics-worker.workers.dev/v1/summary
curl -fsS https://gallery-analytics.gallery-analytics-worker.workers.dev/v1/research-summary
curl -fsS https://gallery-analytics.gallery-analytics-worker.workers.dev/v1/calendar
curl -fsS https://gallery-analytics.gallery-analytics-worker.workers.dev/v1/package-reach
```

All responses must match schema version 1, contain no credential or
account/site identifier, and report either `current` or `stale`. Reconcile
traffic totals with Cloudflare and package counts with the named source windows.

## Monthly off-site backup

The Gallery workflow **Back up cumulative site usage** saves two kinds of
public files for both sites on the separate `usage-backups` branch.
It runs at 09:43 UTC on the 8th, with retries on the 9th and 10th. Run it
manually on `main` to retry. It never replaces an existing file. Check the
Actions log if a month is missing or previously saved calendar figures differ.

- `YYYY-MM.json` is the first cumulative snapshot saved that month, with its
  actual cutoff (`generatedAt`), coverage and published tables. The usage pages
  count toward Other pages. Do not add or difference these files for monthly plots.
- `calendar-YYYY-MM.json` contains visits and page views **during** the named
  UTC month, not a running total. The job backfills missing months after the
  seven-day refresh window. For full-month plots use only `complete: true`.
  November 2026 starts on the 26th. Partial coverage is marked `complete: false`;
  an entirely missing month has null counts, distinct from observed zeros.

The archive cannot restore private daily KV records, suppressed entries or
individual visits. No Cloudflare credentials or additional GitHub secrets are needed.

To recover a cumulative report, download its JSON from the backup branch. From this
directory on `main`, verify it offline before using it (example):

```sh
node scripts/backup-usage.mjs verify 2026-12 /path/to/2026-12.json
```

## Rollback

Roll back the Worker version without deleting the KV namespace or rotating unrelated package-ingest credentials. Keep the daily records. Do not republish legacy host-wide totals as site-specific counts.
