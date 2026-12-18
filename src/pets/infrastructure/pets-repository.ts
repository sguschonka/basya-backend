import { latestSql } from "../../measurements/repository.js";
import type { PoolClient } from "pg";
import type { CreatePet, PatchPet } from "../contracts.js";

export interface PetRow {
  id: string;
  name: string;
  species: CreatePet["species"];
  birth_date: string | null;
  breed: string | null;
  sex: CreatePet["sex"];
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

const projection =
  "id, name, species, breed, sex, to_char(birth_date,'YYYY-MM-DD') AS birth_date, created_at, updated_at, archived_at";

export async function findPet(tx: PoolClient, ownerId: string, id: string) {
  const found = await tx.query<PetRow>(
    "SELECT " + projection + " FROM pets WHERE owner_id=$1 AND id=$2",
    [ownerId, id],
  );
  return found.rows[0];
}

export async function listPets(
  tx: PoolClient,
  ownerId: string,
  archived: boolean,
) {
  const rows = await tx.query<PetRow>(
    "SELECT " +
      projection +
      " FROM pets WHERE owner_id=$1 AND " +
      (archived ? "archived_at IS NOT NULL" : "archived_at IS NULL") +
      " ORDER BY created_at,id",
    [ownerId],
  );
  return rows.rows;
}

export async function insertPet(
  tx: PoolClient,
  ownerId: string,
  body: CreatePet,
) {
  const inserted = await tx.query<PetRow>(
    "INSERT INTO pets (owner_id,id,name,species,birth_date,breed,sex) VALUES ($1,$2,$3,$4,$5,$6,$7) " +
      "ON CONFLICT (owner_id,id) DO NOTHING RETURNING " +
      projection,
    [
      ownerId,
      body.id,
      body.name,
      body.species,
      body.birthDate ?? null,
      body.breed ?? null,
      body.sex ?? null,
    ],
  );
  return inserted.rows[0];
}

export async function updatePet(
  tx: PoolClient,
  ownerId: string,
  id: string,
  body: PatchPet,
) {
  const result = await tx.query<PetRow>(
    "UPDATE pets SET name=coalesce($3,name),species=coalesce($4,species)," +
      "birth_date=CASE WHEN $5 THEN $6::date ELSE birth_date END, breed=CASE WHEN $7 THEN $8 ELSE breed END, sex=CASE WHEN $9 THEN $10 ELSE sex END, updated_at=clock_timestamp() " +
      "WHERE owner_id=$1 AND id=$2 RETURNING " +
      projection,
    [
      ownerId,
      id,
      body.name ?? null,
      body.species ?? null,
      body.birthDate !== undefined,
      body.birthDate ?? null,
      body.breed !== undefined,
      body.breed ?? null,
      body.sex !== undefined,
      body.sex ?? null,
    ],
  );
  return result.rows[0];
}

export async function markArchived(
  tx: PoolClient,
  ownerId: string,
  id: string,
  at: Date,
) {
  await tx.query(
    "UPDATE pets SET archived_at=$3,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND archived_at IS NULL",
    [ownerId, id, at],
  );
}

export async function overview(tx: PoolClient, owner: string, id: string) {
  const result = await tx.query<
    PetRow & {
      avatar_version: string | null;
      latest_weight: {
        id: string;
        weightGrams: number;
        measuredAt: string;
      } | null;
    }
  >(
    `SELECT ${projection}, avatar_version,
 (SELECT json_build_object('id',w.id,'weightGrams',w.weight_grams,
 'measuredAt',to_char(w.measured_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
 FROM (${latestSql}) w) AS latest_weight
 FROM pets WHERE owner_id=$1 AND id=$2`,
    [owner, id],
  );
  return result.rows[0];
}
