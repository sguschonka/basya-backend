import { createHash } from "node:crypto";
import { z } from "zod";
import { invalidInput } from "../../http/error.js";
import { zoneExists } from "../../database/time-zone.js";
import { localDate } from "../../care/contracts.js";
import { petId } from "../../pets/contracts.js";
import type { Context } from "../scope.js";
import type { HistoryItem, HistoryQuery } from "./contracts.js";

const pageSize = 50;
const cursorSchema = z.tuple([
  localDate,
  z.number().int().min(1).max(4),
  petId,
  z.string().regex(/^[A-Za-z0-9_-]{16}$/u),
]);

function readCursor(query: HistoryQuery, scope: string) {
  if (!query.after) return null;
  try {
    const [date, kind, id, origin] = cursorSchema.parse(
      JSON.parse(Buffer.from(query.after, "base64url").toString("utf8")),
    );
    if (origin !== scope || date < query.from || date > query.to)
      throw invalidInput();
    // Accept only the encoding emitted by this endpoint.
    if (
      Buffer.from(JSON.stringify([date, kind, id, origin])).toString(
        "base64url",
      ) !== query.after
    )
      throw invalidInput();
    return [date, kind, id] as const;
  } catch {
    throw invalidInput();
  }
}

interface Row {
  date: string;
  id: string;
  rank: 1 | 2 | 3 | 4;
  title: string | null;
  photo: boolean | null;
  grams: number | null;
  measured_at: Date | null;
}

function dto(row: Row): HistoryItem {
  const base = { date: row.date, id: row.id };
  switch (row.rank) {
    case 4:
      return { ...base, kind: "note", title: row.title!, hasPhoto: row.photo! };
    case 3:
      return {
        ...base,
        kind: "vaccination",
        title: row.title!,
        hasPhoto: row.photo!,
      };
    case 2:
      return { ...base, kind: "treatment", title: row.title! };
    case 1:
      return {
        ...base,
        kind: "weight",
        weightGrams: row.grams!,
        measuredAt: row.measured_at!.toISOString(),
      };
  }
}

export async function readHealthHistory(ctx: Context, query: HistoryQuery) {
  const scope = createHash("sha256")
    .update(
      JSON.stringify([
        ctx.key[0],
        ctx.key[1].toLowerCase(),
        query.from,
        query.to,
        query.timeZone,
      ]),
    )
    .digest()
    .subarray(0, 12)
    .toString("base64url");
  const after = readCursor(query, scope);
  if (!(await zoneExists(ctx.tx, query.timeZone))) throw invalidInput();

  // Civil dates stay civil. For weight only, use local-calendar midnight
  // boundaries against the indexed instant before converting for display.
  const result = await ctx.tx.query<Row>(
    `WITH candidates AS (
      SELECT occurred_on AS day,id,4 AS rank,title,avatar_version IS NOT NULL AS photo,
             NULL::int AS grams,NULL::timestamptz AS measured_at
      FROM medical_notes
      WHERE owner_id=$1 AND pet_id=$2 AND occurred_on BETWEEN $3 AND $4
      UNION ALL
      SELECT given_on,id,3,name,avatar_version IS NOT NULL,NULL,NULL
      FROM vaccinations
      WHERE owner_id=$1 AND pet_id=$2 AND given_on BETWEEN $3 AND $4
      UNION ALL
      SELECT starts_on,id,2,name,NULL,NULL,NULL
      FROM treatments
      WHERE owner_id=$1 AND pet_id=$2 AND starts_on BETWEEN $3 AND $4
        AND starts_on<=($6::timestamptz AT TIME ZONE time_zone)::date
      UNION ALL
      SELECT (measured_at AT TIME ZONE $5)::date,id,1,NULL,NULL,weight_grams,measured_at
      FROM pet_weights
      WHERE owner_id=$1 AND pet_id=$2
        AND measured_at>=($3::date::timestamp AT TIME ZONE $5)
        AND measured_at<(($4::date+1)::timestamp AT TIME ZONE $5)
    )
    SELECT to_char(day,'YYYY-MM-DD') AS date,id,rank,title,photo,grams,measured_at
    FROM candidates
    WHERE $7::date IS NULL OR (day,rank,id)<($7::date,$8::int,$9::uuid)
    ORDER BY day DESC,rank DESC,id DESC LIMIT $10`,
    [
      ...ctx.key,
      query.from,
      query.to,
      query.timeZone,
      ctx.now,
      after?.[0] ?? null,
      after?.[1] ?? null,
      after?.[2] ?? null,
      pageSize + 1,
    ],
  );
  const page = result.rows.slice(0, pageSize);
  const last = page.at(-1);
  return {
    items: page.map(dto),
    nextCursor:
      result.rows.length > pageSize && last
        ? Buffer.from(
            JSON.stringify([last.date, last.rank, last.id, scope]),
          ).toString("base64url")
        : null,
  };
}
