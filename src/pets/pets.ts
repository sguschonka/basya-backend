import { PoolClient } from "pg";
import { AuthService } from "../auth/auth.js";
import { CreatePet, PatchPet } from "../contracts.js";
import { ApiError } from "../http/error.js";

interface PetRow {
  id: string;
  name: string;
  species: CreatePet["species"];
  birth_date: string | null;
  created_at: Date;
  updated_at: Date;
}

const projection =
  "id, name, species, to_char(birth_date,'YYYY-MM-DD') AS birth_date, created_at, updated_at";
const dto = (row: PetRow) => ({
  id: row.id,
  name: row.name,
  species: row.species,
  birthDate: row.birth_date,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});
const notFound = () => new ApiError(404, "PET_NOT_FOUND");

export class PetsService {
  constructor(private readonly auth: AuthService) {}

  private async select(
    tx: PoolClient,
    ownerId: string,
    id: string,
  ): Promise<PetRow> {
    const found = await tx.query<PetRow>(
      "SELECT " + projection + " FROM pets WHERE owner_id=$1 AND id=$2",
      [ownerId, id],
    );
    const pet = found.rows[0];
    if (!pet) throw notFound();
    return pet;
  }

  list(token: string) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const rows = await tx.query<PetRow>(
        "SELECT " +
          projection +
          " FROM pets WHERE owner_id=$1 ORDER BY created_at,id",
        [owner.id],
      );
      return rows.rows.map(dto);
    });
  }
  get(token: string, id: string) {
    return this.auth.asOwner(token, async (tx, owner) =>
      dto(await this.select(tx, owner.id, id)),
    );
  }
  create(token: string, body: CreatePet) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const inserted = await tx.query<PetRow>(
        "INSERT INTO pets (owner_id,id,name,species,birth_date) VALUES ($1,$2,$3,$4,$5) " +
          "ON CONFLICT (owner_id,id) DO NOTHING RETURNING " +
          projection,
        [owner.id, body.id, body.name, body.species, body.birthDate ?? null],
      );
      const row =
        inserted.rows[0] ?? (await this.select(tx, owner.id, body.id));
      if (
        row.name !== body.name ||
        row.species !== body.species ||
        row.birth_date !== (body.birthDate ?? null)
      ) {
        throw new ApiError(409, "PET_CREATE_CONFLICT");
      }
      return dto(row);
    });
  }
  patch(token: string, id: string, body: PatchPet) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const result = await tx.query<PetRow>(
        "UPDATE pets SET name=coalesce($3,name),species=coalesce($4,species)," +
          "birth_date=CASE WHEN $5 THEN $6::date ELSE birth_date END, updated_at=clock_timestamp() " +
          "WHERE owner_id=$1 AND id=$2 RETURNING " +
          projection,
        [
          owner.id,
          id,
          body.name ?? null,
          body.species ?? null,
          body.birthDate !== undefined,
          body.birthDate ?? null,
        ],
      );
      const pet = result.rows[0];
      if (!pet) throw notFound();
      return dto(pet);
    });
  }
  delete(token: string, id: string) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const result = await tx.query(
        "DELETE FROM pets WHERE owner_id=$1 AND id=$2",
        [owner.id, id],
      );
      if (!result.rowCount) throw notFound();
    });
  }
}
