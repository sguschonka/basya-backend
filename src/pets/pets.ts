import { ApiError } from "../application/api-error.js";
import type { AuthService } from "../auth/auth.js";
import type { CreatePet, PatchPet } from "./contracts.js";
import * as repository from "./infrastructure/pets-repository.js";
import type { PetRow } from "./infrastructure/pets-repository.js";

const dto = (row: PetRow) => ({
  id: row.id,
  name: row.name,
  species: row.species,
  birthDate: row.birth_date,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});
const notFound = () => new ApiError(404, "PET_NOT_FOUND");

function requirePet(pet: PetRow | undefined): PetRow {
  if (!pet) throw notFound();
  return pet;
}

export class PetsService {
  constructor(private readonly auth: AuthService) {}

  list(token: string) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const rows = await repository.listPets(tx, owner.id);
      return rows.map(dto);
    });
  }

  get(token: string, id: string) {
    return this.auth.asOwner(token, async (tx, owner) =>
      dto(requirePet(await repository.findPet(tx, owner.id, id))),
    );
  }

  overview(token: string, id: string) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const row = await repository.overview(tx, owner.id, id);
      if (!row) throw notFound();
      return {
        pet: { ...dto(row), breed: row.breed, sex: row.sex },
        avatarVersion: row.avatar_version,
        latestWeight: row.latest_weight,
      };
    });
  }
  create(token: string, body: CreatePet) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const inserted = await repository.insertPet(tx, owner.id, body);
      const row =
        inserted ?? requirePet(await repository.findPet(tx, owner.id, body.id));
      if (
        row.name !== body.name ||
        row.species !== body.species ||
        row.birth_date !== (body.birthDate ?? null) ||
        (body.breed !== undefined && body.breed !== row.breed) ||
        (body.sex !== undefined && body.sex !== row.sex)
      ) {
        throw new ApiError(409, "PET_CREATE_CONFLICT");
      }
      return dto(row);
    });
  }

  patch(token: string, id: string, body: PatchPet) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const pet = await repository.updatePet(tx, owner.id, id, body);
      return dto(requirePet(pet));
    });
  }

  delete(token: string, id: string) {
    return this.auth.asOwner(token, async (tx, owner) => {
      if (!(await repository.deletePet(tx, owner.id, id))) throw notFound();
    });
  }
}
