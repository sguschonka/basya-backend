import type { CareToday } from "./contracts.js";
import { occurrenceDto } from "./care-view.js";
import type { TodayRow } from "./infrastructure/care-repository.js";
import { actionView } from "./occurrence-actions.js";

export const previewLimit = 8;
export const todayHorizon = 7;

export function todayDto(
  rows: TodayRow[],
  now: Date,
  timeZone: string,
): CareToday {
  const stats = rows[0]!;
  function section(bucket: "overdue" | "today" | "upcoming") {
    const matched = rows.filter(
      (row): row is Exclude<TodayRow, { bucket: null }> =>
        row.bucket === bucket,
    );
    const items = matched.slice(0, previewLimit).map((row) => ({
      ...occurrenceDto(row, now)!,
      action: actionView(row, now),
    }));
    return { items, hasMore: matched.length > previewLimit };
  }
  return {
    localDate: stats.local_date,
    timeZone,
    from: stats.from_date,
    to: stats.to_date,
    progress: {
      total: stats.total,
      done: stats.done,
      skipped: stats.skipped,
      pending: stats.pending,
    },
    overdue: section("overdue"),
    today: section("today"),
    upcoming: section("upcoming"),
  };
}
