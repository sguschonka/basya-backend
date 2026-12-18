import { ApiError } from "../../application/api-error.js";
import type { Context } from "../scope.js";
import type {
  MedicalNote,
  MedicalNotePatch,
  NewMedicalNote,
} from "./contracts.js";

const owned = "owner_id=$1 AND pet_id=$2 AND id=$3";
const fields = `id,title,to_char(occurred_on,'YYYY-MM-DD') AS "occurredOn",
  note,version,avatar_version AS "photoVersion"`;
const missing = () => new ApiError(404, "MEDICAL_NOTE_NOT_FOUND");

export async function readMedicalNote({ tx, key }: Context, id: string) {
  const result = await tx.query<MedicalNote>(
    `SELECT ${fields} FROM medical_notes WHERE ${owned}`,
    [...key, id],
  );
  const note = result.rows[0];
  if (!note) throw missing();
  return note;
}

export async function addMedicalNote(ctx: Context, input: NewMedicalNote) {
  // HealthScope holds the owning pet lock for both create and delete.
  const retired = await ctx.tx.query(
    `SELECT 1 FROM medical_note_tombstones WHERE ${owned}`,
    [...ctx.key, input.id],
  );
  if (retired.rowCount) throw new ApiError(409, "MEDICAL_NOTE_RETIRED");
  const note = input.note ?? null;
  const result = await ctx.tx.query<MedicalNote>(
    `INSERT INTO medical_notes (owner_id,pet_id,id,title,occurred_on,note)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (owner_id,pet_id,id)
     DO NOTHING RETURNING ${fields}`,
    [...ctx.key, input.id, input.title, input.occurredOn, note],
  );
  if (result.rows[0]) return result.rows[0];
  const existing = await readMedicalNote(ctx, input.id);
  if (
    existing.title !== input.title ||
    existing.occurredOn !== input.occurredOn ||
    existing.note !== note
  )
    throw new ApiError(409, "MEDICAL_NOTE_CREATE_CONFLICT");
  return existing;
}

export async function editMedicalNote(
  ctx: Context,
  id: string,
  input: MedicalNotePatch,
) {
  const current = await readMedicalNote(ctx, id);
  if (current.version !== input.expectedVersion)
    throw new ApiError(409, "MEDICAL_NOTE_VERSION_CONFLICT");
  const result = await ctx.tx.query<MedicalNote>(
    `UPDATE medical_notes SET title=$4,occurred_on=$5,note=$6,version=version+1,
       updated_at=clock_timestamp()
     WHERE ${owned} RETURNING ${fields}`,
    [
      ...ctx.key,
      id,
      input.title ?? current.title,
      input.occurredOn ?? current.occurredOn,
      input.note === undefined ? current.note : input.note,
    ],
  );
  return result.rows[0]!;
}

export async function deleteMedicalNote({ tx, key }: Context, id: string) {
  const result = await tx.query(
    `WITH removed AS (
       DELETE FROM medical_notes WHERE ${owned} RETURNING owner_id,pet_id,id
     )
     INSERT INTO medical_note_tombstones (owner_id,pet_id,id)
     SELECT owner_id,pet_id,id FROM removed`,
    [...key, id],
  );
  if (!result.rowCount) throw missing();
}
