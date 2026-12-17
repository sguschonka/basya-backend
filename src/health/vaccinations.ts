import { z } from "zod";
import type { Context } from "./scope.js";
import { localDay, schedule, retire } from "./scope.js";
import { vaccineCreate, vaccineEdit, vaccine } from "./contracts.js";
import { ApiError, invalidInput } from "../http/error.js";

type RecordDto = z.output<typeof vaccine>;
const columns = `id,name,version,time_zone AS "timeZone",schedule_id AS "scheduleId",avatar_version AS "photoVersion",
to_char(given_on,'YYYY-MM-DD') AS "givenOn",CASE WHEN next_at IS NOT NULL THEN
json_build_object('date',to_char(next_at AT TIME ZONE time_zone,'YYYY-MM-DD'),'time',to_char(next_at AT TIME ZONE time_zone,'HH24:MI')) END AS next`;
const owned = "owner_id=$1 AND pet_id=$2";
export async function vaccines({ tx, key }: Context) {
  return (
    await tx.query<RecordDto>(
      `SELECT ${columns} FROM vaccinations WHERE ${owned} ORDER BY given_on DESC NULLS LAST,id`,
      key,
    )
  ).rows;
}
export async function nearest({ tx, key, now }: Context) {
  return (
    (
      await tx.query<{ id: string; name: string; date: string }>(
        `SELECT id,name,to_char(next_at AT TIME ZONE time_zone,'YYYY-MM-DD') AS date FROM vaccinations WHERE ${owned} AND next_at >= $3 ORDER BY next_at,id LIMIT 1`,
        [...key, now],
      )
    ).rows[0] ?? null
  );
}
async function find({ tx, key }: Context, id: string) {
  return (
    await tx.query<RecordDto>(
      `SELECT ${columns} FROM vaccinations WHERE ${owned} AND id=$3`,
      [...key, id],
    )
  ).rows[0];
}
const conflict = () => new ApiError(409, "VACCINATION_CONFLICT");
export async function saveVaccine(
  ctx: Context,
  id: string,
  input: z.output<typeof vaccineCreate> | z.output<typeof vaccineEdit>,
) {
  const { tx, key, now } = ctx;
  const old = await find(ctx, id);
  if ("expectedVersion" in input) {
    if (!old) throw new ApiError(404, "VACCINATION_NOT_FOUND");
    if (old.version !== input.expectedVersion) throw conflict();
  } else if (old) {
    if (
      old.name === input.name &&
      old.givenOn === input.givenOn &&
      old.timeZone === input.timeZone &&
      old.next?.date === input.next?.date &&
      old.next?.time === input.next?.time
    )
      return old;
    throw conflict();
  }
  const merged = { ...old, ...input };
  const resultData = vaccineCreate.safeParse({
    id,
    name: merged.name,
    givenOn: merged.givenOn,
    timeZone: merged.timeZone,
    next: merged.next,
  });
  if (!resultData.success) throw invalidInput();
  const data = resultData.data;
  const { name, givenOn, timeZone, next } = data;
  const today = await localDay(ctx, timeZone);
  if (givenOn && givenOn > today) throw invalidInput();
  const changed =
    !old ||
    old.next?.date !== next?.date ||
    old.next?.time !== next?.time ||
    old.timeZone !== timeZone ||
    old.name !== name;
  let scheduleId = old?.scheduleId ?? null;
  let instant: Date | null = null;
  if (next) {
    const stamp = next.date + " " + next.time;
    const result = await tx.query<{ instant: Date; valid: boolean }>(
      "SELECT t AS instant,(t AT TIME ZONE $2)=$1::timestamp AS valid FROM (SELECT $1::timestamp AT TIME ZONE $2 AS t) a",
      [stamp, timeZone],
    );
    const slot = result.rows[0]!;
    if (!slot.valid || (changed && slot.instant <= now)) throw invalidInput();
    instant = slot.instant;
  }
  if (changed) {
    if (scheduleId) await retire(ctx, scheduleId);
    scheduleId = next
      ? await schedule(ctx, {
          title: name,
          kind: "vaccination",
          timeZone,
          startsOn: next.date,
          recurrence: { kind: "once", times: [next.time] },
          remind: true,
        })
      : null;
  }
  const args = [...key, id, name, givenOn, timeZone, instant, scheduleId];
  const sql = old
    ? `UPDATE vaccinations SET name=$4,given_on=$5,time_zone=$6,next_at=$7,schedule_id=$8,version=version+1 WHERE ${owned} AND id=$3`
    : "INSERT INTO vaccinations(owner_id,pet_id,id,name,given_on,time_zone,next_at,schedule_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)";
  return (await tx.query<RecordDto>(sql + " RETURNING " + columns, args))
    .rows[0]!;
}
export async function deleteVaccine(ctx: Context, id: string) {
  const old = await find(ctx, id);
  if (!old) throw new ApiError(404, "VACCINATION_NOT_FOUND");
  if (old.scheduleId) await retire(ctx, old.scheduleId);
  await ctx.tx.query(`DELETE FROM vaccinations WHERE ${owned} AND id=$3`, [
    ...ctx.key,
    id,
  ]);
}
