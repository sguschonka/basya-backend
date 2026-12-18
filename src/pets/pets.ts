import { ApiError } from "../application/api-error.js";
import { pauseArchivedPetCare } from "../care/infrastructure/care-repository.js";
import { petArchived, requireOwnedPet } from "./application/pet-scope.js";
import { lockOwnedPet } from "./infrastructure/pet-scope.js";
import type { CareClock } from "../care/clock.js";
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
const archiveDate = (row: PetRow) =>
  row.archived_at ? { archivedAt: row.archived_at.toISOString() } : {};

const notFound = () => new ApiError(404, "PET_NOT_FOUND");

function requirePet(pet: PetRow | undefined): PetRow {
  if (!pet) throw notFound();
  return pet;
}

export class PetsService {
  constructor(
    private readonly auth: AuthService,
    private readonly clock: CareClock,
  ) {}

  list(token: string, archived: boolean) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const rows = await repository.listPets(tx, owner.id, archived);
      return rows.map((row) => ({ ...dto(row), ...archiveDate(row) }));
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
        pet: {
          ...dto(row),
          breed: row.breed,
          sex: row.sex,
          ...archiveDate(row),
        },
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
      if (row.archived_at) throw petArchived();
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
      await requireOwnedPet(tx, owner.id, id, true);
      const pet = await repository.updatePet(tx, owner.id, id, body);
      return dto(requirePet(pet));
    });
  }

  archive(token: string, id: string) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const current = await lockOwnedPet(tx, owner.id, id, true);
      if (!current) throw notFound();
      if (current.archived_at) return;
      const archivedAt = await this.clock(tx);
      await repository.markArchived(tx, owner.id, id, archivedAt);
      await pauseArchivedPetCare(tx, owner.id, id, archivedAt);
    });
  }
}
