import type { PoolClient } from "pg";
import type { PeriodQuery, WeightInput, WeightPatch } from "./contracts.js";

export type Scope = [owner: string, pet: string];
export interface Row {
  id: string;
  measured_at: Date;
  weight_grams: number;
  comment: string | null;
  created_at: Date;
  updated_at: Date;
}
const columns = "id,measured_at,weight_grams,comment,created_at,updated_at";
const owned = "owner_id=$1 AND pet_id=$2";
const newest = "ORDER BY measured_at DESC,id DESC";
export async function insert(tx: PoolClient, key: Scope, input: WeightInput) {
  const values = [
    ...key,
    input.id,
    input.measuredAt,
    input.weightGrams,
    input.comment ?? null,
  ];
  const result = await tx.query<Row>(
    `INSERT INTO pet_weights(owner_id,pet_id,id,measured_at,weight_grams,comment)
 VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING ${columns}`,
    values,
  );
  if (result.rows[0]) return result.rows[0];
  return (
    await tx.query<Row>(
      `SELECT ${columns} FROM pet_weights WHERE ${owned} AND id=$3 AND measured_at=$4 AND weight_grams=$5 AND comment IS NOT DISTINCT FROM $6`,
      values,
    )
  ).rows[0];
}
export async function update(
  tx: PoolClient,
  key: Scope,
  id: string,
  input: WeightPatch,
) {
  return (
    await tx.query<Row>(
      `UPDATE pet_weights SET measured_at=coalesce($4,measured_at),
 weight_grams=coalesce($5,weight_grams),comment=CASE WHEN $6 THEN $7 ELSE comment END,updated_at=clock_timestamp()
 WHERE ${owned} AND id=$3 RETURNING ${columns}`,
      [
        ...key,
        id,
        input.measuredAt,
        input.weightGrams,
        input.comment !== undefined,
        input.comment,
      ],
    )
  ).rows[0];
}
export async function remove(tx: PoolClient, key: Scope, id: string) {
  return (
    await tx.query(`DELETE FROM pet_weights WHERE ${owned} AND id=$3`, [
      ...key,
      id,
    ])
  ).rowCount;
}
export const pageSize = 50;
export async function history(
  tx: PoolClient,
  key: Scope,
  cursor?: { time: string; id: string },
) {
  return (
    await tx.query<Row>(
      `SELECT ${columns} FROM pet_weights WHERE ${owned}
 AND ($3::timestamptz IS NULL OR (measured_at,id)<($3,$4::uuid)) ${newest} LIMIT $5`,
      [...key, cursor?.time, cursor?.id, pageSize + 1],
    )
  ).rows;
}
const intervals = {
  week: "7 days",
  month: "1 month",
  quarter: "3 months",
  year: "1 year",
};
export const latestSql = `SELECT ${columns} FROM pet_weights WHERE ${owned} ${newest} LIMIT 1`;
type SummaryRow = Row & {
  first_day: string;
  last_day: string;
  points: { id: string; weightGrams: number; measuredAt: string }[];
};
// One statement keeps latest and the chart on the same snapshot. Shift local
// dates before converting both midnight boundaries to absolute instants.
export async function summary(
  tx: PoolClient,
  key: Scope,
  query: PeriodQuery,
  now: Date,
) {
  const result = await tx.query<SummaryRow>(
    `WITH today AS (
 SELECT ($3::timestamptz AT TIME ZONE $4)::date AS d
 ), bounds AS (SELECT d,(d-$5::interval)::date AS start FROM today)
 SELECT to_char(start,'YYYY-MM-DD') AS first_day,to_char(d,'YYYY-MM-DD') AS last_day,
 latest.*,coalesce((SELECT json_agg(json_build_object('id',id,'weightGrams',weight_grams,
 'measuredAt',to_char(measured_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY measured_at,id)
 FROM pet_weights WHERE ${owned} AND measured_at >= (start::timestamp AT TIME ZONE $4)
 AND measured_at < ((d+1)::timestamp AT TIME ZONE $4)), '[]'::json) AS points
 FROM bounds LEFT JOIN (${latestSql}) latest ON true`,
    [...key, now, query.timeZone, intervals[query.period]],
  );
  return result.rows[0]!;
}
