import type { PoolClient } from "pg";
import type { CreatePet, PatchPet } from "../contracts.js";

export interface PetRow {
  id: string;
  name: string;
  species: CreatePet["species"];
  birth_date: string | null;
  created_at: Date;
  updated_at: Date;
}

const projection =
  "id, name, species, to_char(birth_date,'YYYY-MM-DD') AS birth_date, created_at, updated_at";

export async function findPet(tx: PoolClient, ownerId: string, id: string) {
  const found = await tx.query<PetRow>(
    "SELECT " + projection + " FROM pets WHERE owner_id=$1 AND id=$2",
    [ownerId, id],
  );
  return found.rows[0];
}

export async function listPets(tx: PoolClient, ownerId: string) {
  const rows = await tx.query<PetRow>(
    "SELECT " +
      projection +
      " FROM pets WHERE owner_id=$1 ORDER BY created_at,id",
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
    "INSERT INTO pets (owner_id,id,name,species,birth_date) VALUES ($1,$2,$3,$4,$5) " +
      "ON CONFLICT (owner_id,id) DO NOTHING RETURNING " +
      projection,
    [ownerId, body.id, body.name, body.species, body.birthDate ?? null],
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
      "birth_date=CASE WHEN $5 THEN $6::date ELSE birth_date END, updated_at=clock_timestamp() " +
      "WHERE owner_id=$1 AND id=$2 RETURNING " +
      projection,
    [
      ownerId,
      id,
      body.name ?? null,
      body.species ?? null,
      body.birthDate !== undefined,
      body.birthDate ?? null,
    ],
  );
  return result.rows[0];
}

export async function deletePet(tx: PoolClient, ownerId: string, id: string) {
  const result = await tx.query(
    "DELETE FROM pets WHERE owner_id=$1 AND id=$2",
    [ownerId, id],
  );
  return Boolean(result.rowCount);
}
