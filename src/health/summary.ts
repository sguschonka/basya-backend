import type { Context } from "./scope.js";
import { localDay } from "./scope.js";
import { courses } from "./treatments.js";
import { nearest } from "./vaccinations.js";
import { summary as weightSummary } from "../measurements/repository.js";

export function sparkline<T>(points: T[]): T[] {
  if (points.length <= 7) return points;
  return Array.from(
    { length: 7 },
    (_, i) => points[Math.round((i * (points.length - 1)) / 6)]!,
  );
}

export async function healthSummary(ctx: Context, timeZone: string) {
  await localDay(ctx, timeZone);
  const nextVaccination = ctx.archived ? null : await nearest(ctx);
  const activeTreatments = (
    ctx.archived ? [] : await courses(ctx, undefined, true)
  ).map(({ id, name, currentDay, totalDays, nextIntakeAt, overdueCount }) => ({
    id,
    name,
    currentDay,
    totalDays,
    nextIntakeAt,
    overdueCount,
  }));
  const row = await weightSummary(
    ctx.tx,
    ctx.key,
    { period: "month", timeZone },
    ctx.now,
  );
  return {
    nextVaccination,
    activeTreatments,
    weight: {
      latest: row.id
        ? {
            id: row.id,
            weightGrams: row.weight_grams,
            measuredAt: row.measured_at.toISOString(),
          }
        : null,
      points: sparkline(row.points),
    },
  };
}
