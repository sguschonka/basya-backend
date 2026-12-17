import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { ApiError } from "../application/api-error.js";
import type { Context } from "./scope.js";
import { localDay, retire, schedule } from "./scope.js";
import type { treatmentCreate, treatment } from "./contracts.js";

type Input = z.output<typeof treatmentCreate>;
type Course = z.output<typeof treatment>;
type CourseRow = Omit<Course, "stoppedAt" | "nextIntakeAt"> & {
  stoppedAt: Date | null;
  nextIntakeAt: Date | null;
};

// Fetch courses, assignments and pending slots in one query. A stopped
// course keeps its day of cessation instead of progressing indefinitely.
export async function courses(
  { tx, key, now }: Context,
  id?: string,
  activeOnly = false,
): Promise<Course[]> {
  const result = await tx.query<CourseRow>(
    `WITH selected AS (
 SELECT *, (coalesce(stopped_at,$3::timestamptz) AT TIME ZONE time_zone)::date AS day
 FROM treatments WHERE owner_id=$1 AND pet_id=$2 AND ($4::uuid IS NULL OR id=$4)
 ), dated AS (
 SELECT *, CASE WHEN stopped_at IS NOT NULL THEN 'stopped' WHEN day<starts_on THEN 'planned'
 WHEN day>ends_on THEN 'completed' ELSE 'active' END AS state FROM selected
 )
 SELECT c.id,c.name,c.time_zone AS "timeZone",to_char(c.starts_on,'YYYY-MM-DD') AS "startsOn",
 to_char(c.ends_on,'YYYY-MM-DD') AS "endsOn",c.stopped_at AS "stoppedAt", c.state AS status,
 greatest(0,least(c.day,c.ends_on)-c.starts_on+1) AS "currentDay",
 c.ends_on-c.starts_on+1 AS "totalDays", meds.items AS medications,
 pending.next_at AS "nextIntakeAt",pending.overdue AS "overdueCount"
 FROM dated c
 CROSS JOIN LATERAL (
 SELECT json_agg(json_build_object('name',s.title,'dosage',m.dosage,'scheduleId',s.id,
 'times',ARRAY(SELECT left(t::text,5) FROM unnest(s.local_times) t)) ORDER BY m.position) AS items
 FROM treatment_medications m JOIN care_schedules s
 ON s.owner_id=m.owner_id AND s.pet_id=m.pet_id AND s.id=m.schedule_id
 WHERE m.owner_id=$1 AND m.pet_id=$2 AND m.treatment_id=c.id
 ) meds
 CROSS JOIN LATERAL (
 SELECT min(o.scheduled_at) FILTER(WHERE o.scheduled_at >= $3) AS next_at,
 count(*) FILTER(WHERE o.scheduled_at < $3)::int AS overdue
 FROM treatment_medications m JOIN care_occurrences o ON o.owner_id=m.owner_id
 AND o.pet_id=m.pet_id AND o.schedule_id=m.schedule_id
 WHERE m.owner_id=$1 AND m.pet_id=$2 AND m.treatment_id=c.id
 AND o.kind='medication' AND o.status='pending'
 ) pending WHERE NOT $5::boolean OR c.state='active' ORDER BY c.starts_on DESC,c.id`,
    [...key, now, id ?? null, activeOnly],
  );
  return result.rows.map((row) => ({
    ...row,
    stoppedAt: row.stoppedAt?.toISOString() ?? null,
    nextIntakeAt: row.nextIntakeAt?.toISOString() ?? null,
  }));
}
export async function course(ctx: Context, id: string) {
  const row = (await courses(ctx, id))[0];
  if (!row) throw new ApiError(404, "TREATMENT_NOT_FOUND");
  return row;
}
export async function createCourse(ctx: Context, input: Input) {
  const { tx, key } = ctx;
  const medications = input.medications.map((m) => ({
    ...m,
    times: [...m.times].sort(),
  }));
  const existing = (await courses(ctx, input.id))[0];
  if (existing) {
    const previous = existing.medications.map(({ name, dosage, times }) => ({
      name,
      dosage,
      times,
    }));
    if (
      existing.name !== input.name ||
      existing.startsOn !== input.startsOn ||
      existing.endsOn !== input.endsOn ||
      existing.timeZone !== input.timeZone ||
      !isDeepStrictEqual(previous, medications)
    )
      throw new ApiError(409, "TREATMENT_CONFLICT");
    return existing;
  }
  await localDay(ctx, input.timeZone);
  await tx.query(
    "INSERT INTO treatments(owner_id,pet_id,id,name,time_zone,starts_on,ends_on) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [
      ...key,
      input.id,
      input.name,
      input.timeZone,
      input.startsOn,
      input.endsOn,
    ],
  );
  for (const [index, m] of medications.entries()) {
    const scheduleId = await schedule(ctx, {
      title: m.name,
      kind: "medication",
      timeZone: input.timeZone,
      startsOn: input.startsOn,
      endsOn: input.endsOn,
      recurrence: { kind: "daily", times: m.times },
      remind: true,
    });
    await tx.query(
      "INSERT INTO treatment_medications(owner_id,pet_id,treatment_id,position,schedule_id,dosage) VALUES ($1,$2,$3,$4,$5,$6)",
      [...key, input.id, index, scheduleId, m.dosage],
    );
  }
  return course(ctx, input.id);
}
export async function stopCourse(ctx: Context, id: string) {
  const current = await course(ctx, id);
  if (current.status === "stopped" || current.status === "completed")
    return current;
  for (const m of current.medications) {
    await retire(ctx, m.scheduleId);
    // Never turn a missed intake into a completed one on stop.
    await ctx.tx.query(
      "UPDATE care_occurrences SET status='cancelled' WHERE owner_id=$1 AND pet_id=$2 AND schedule_id=$3 AND status='pending'",
      [...ctx.key, m.scheduleId],
    );
  }
  await ctx.tx.query(
    "UPDATE treatments SET stopped_at=$4 WHERE owner_id=$1 AND pet_id=$2 AND id=$3",
    [...ctx.key, id, ctx.now],
  );
  return course(ctx, id);
}
