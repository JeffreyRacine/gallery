// Intersect the observed intervals with UTC calendar months. A gap is not a zero.
export function calendarWindows(coverage, generatedAt) {
  const monthStart = iso => iso.slice(0, 7) + "-01T00:00:00.000Z";
  const windows = [];
  let start = monthStart(coverage[0].from);
  while (start <= generatedAt) {
    const next = new Date(start);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const end = next.toISOString();
    const intervals = coverage
      .filter(({ from, until }) => from < end && until > start)
      .map(({ from, until }) => ({
        from: from < start ? start : from,
        until: until > end ? end : until
      }));
    windows.push({
      month: start.slice(0, 7),
      complete: intervals.length === 1 && intervals[0].from === start && intervals[0].until === end,
      coverage: intervals
    });
    start = end;
  }
  return windows;
}

export function counts(site) {
  const { visits, pageViews } = site;
  if (!Number.isSafeInteger(visits) || !Number.isSafeInteger(pageViews)
      || visits < 0 || visits > pageViews) throw new Error("Invalid calendar counts");
  return { visits, pageViews };
}
