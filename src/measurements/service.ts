import { zoneExists } from "../database/time-zone.js";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { AuthService } from "../auth/auth.js";
import type { CareClock } from "../care/clock.js";
import { ApiError, invalidInput } from "../http/error.js";
import { requireOwnedPet } from "../pets/application/pet-scope.js";
import type { PeriodQuery, WeightInput, WeightPatch } from "./contracts.js";
import * as repo from "./repository.js";
function dto(r: repo.Row) {
  return {
    id: r.id,
    weightGrams: r.weight_grams,
    measuredAt: r.measured_at.toISOString(),
    comment: r.comment,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
const cursorSchema = z.tuple([
  z.uuid(),
  z.iso.datetime({ precision: 3 }),
  z.uuid(),
]);
function decode(after: string, pet: string) {
  try {
    const [scope, time, id] = cursorSchema.parse(
      JSON.parse(Buffer.from(after, "base64url").toString("utf8")),
    );
    if (scope !== pet) throw invalidInput();
    return { time, id };
  } catch {
    throw invalidInput();
  }
}
export class WeightsService {
  constructor(
    private readonly auth: AuthService,
    private readonly clock: CareClock,
  ) {}
  private scoped<T>(
    token: string,
    pet: string,
    write: boolean,
    work: (tx: PoolClient, key: repo.Scope) => Promise<T>,
  ) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const scope = await requireOwnedPet(tx, owner.id, pet, write);
      return work(tx, [owner.id, scope.id]);
    });
  }
  create(token: string, pet: string, input: WeightInput) {
    return this.scoped(token, pet, true, async (tx, key) => {
      if (Date.parse(input.measuredAt) > (await this.clock(tx)).valueOf())
        throw invalidInput();
      const row = await repo.insert(tx, key, input);
      if (!row) throw new ApiError(409, "WEIGHT_CREATE_CONFLICT");
      return dto(row);
    });
  }
  update(token: string, pet: string, id: string, input: WeightPatch) {
    return this.scoped(token, pet, true, async (tx, key) => {
      if (
        input.measuredAt &&
        Date.parse(input.measuredAt) > (await this.clock(tx)).valueOf()
      )
        throw invalidInput();
      const row = await repo.update(tx, key, id, input);
      if (!row) throw new ApiError(404, "WEIGHT_NOT_FOUND");
      return dto(row);
    });
  }
  remove(token: string, pet: string, id: string) {
    return this.scoped(token, pet, true, async (tx, key) => {
      if (!(await repo.remove(tx, key, id)))
        throw new ApiError(404, "WEIGHT_NOT_FOUND");
    });
  }
  history(token: string, pet: string, after?: string) {
    return this.scoped(token, pet, false, async (tx, key) => {
      const rows = await repo.history(
        tx,
        key,
        after ? decode(after, key[1]) : undefined,
      );
      const items = rows.slice(0, repo.pageSize).map(dto);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          last && rows.length > repo.pageSize
            ? Buffer.from(
                JSON.stringify([key[1], last.measuredAt, last.id]),
              ).toString("base64url")
            : null,
      };
    });
  }
  summary(token: string, pet: string, query: PeriodQuery) {
    return this.scoped(token, pet, false, async (tx, key) => {
      if (!(await zoneExists(tx, query.timeZone))) throw invalidInput();
      const row = await repo.summary(tx, key, query, await this.clock(tx));
      const points = row.points;
      return {
        ...query,
        from: row.first_day,
        to: row.last_day,
        latest: row.id ? dto(row) : null,
        points,
        changeGrams:
          points.length < 2
            ? null
            : points.at(-1)!.weightGrams - points[0]!.weightGrams,
      };
    });
  }
}
