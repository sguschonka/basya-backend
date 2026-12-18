import { randomUUID } from "node:crypto";
import { requireOwnedPet } from "../pets/application/pet-scope.js";
import type { AuthService } from "../auth/auth.js";
import type { Database } from "../database/database.js";
import { ApiError } from "../application/api-error.js";
import {
  objectKey,
  renderAvatar,
  type AvatarStore,
  type Size,
} from "./storage.js";

const unavailable = () => new ApiError(503, "AVATAR_STORAGE_UNAVAILABLE", 30);
const missing = () => new ApiError(404, "PET_NOT_FOUND");
export class Avatars {
  constructor(
    private readonly auth: AuthService,
    private readonly store?: AvatarStore,
  ) {}
  private current(token: string, id: string, vaccine?: string, write = false) {
    return this.auth.asOwner(token, async (tx, owner) => {
      if (write) await requireOwnedPet(tx, owner.id, id, true);
      const row = (
        await tx.query<{ avatar_version: string | null }>(
          vaccine
            ? "SELECT avatar_version FROM vaccinations WHERE owner_id=$1 AND pet_id=$2 AND id=$3"
            : "SELECT avatar_version FROM pets WHERE owner_id=$1 AND id=$2",
          vaccine ? [owner.id, id, vaccine] : [owner.id, id],
        )
      ).rows[0];
      if (!row) throw missing();
      return row.avatar_version;
    });
  }
  async replace(
    token: string,
    id: string,
    body: Buffer,
    mime: string,
    vaccine?: string,
  ) {
    await this.current(token, id, vaccine, true);
    if (!this.store) throw unavailable();
    const output = await renderAvatar(body, mime);
    const version = randomUUID();
    await this.auth.asOwner(token, async (tx, owner) => {
      await requireOwnedPet(tx, owner.id, id, true);
      await tx.query("INSERT INTO avatar_cleanup(version) VALUES ($1)", [
        version,
      ]);
    });
    try {
      for (const size of ["full", "thumb"] as const)
        await this.store.put(objectKey(version, size), output[size]);
    } catch {
      throw unavailable();
    }
    // Recheck the live session after S3 I/O. Claim the staged pair and swap
    // the pointer atomically. Failed uploads remain eligible for cleanup.
    return this.auth.asOwner(token, async (tx, owner) => {
      await requireOwnedPet(tx, owner.id, id, true);
      const claimed = await tx.query(
        "DELETE FROM avatar_cleanup WHERE version=$1 AND due_at>clock_timestamp()",
        [version],
      );
      if (!claimed.rowCount) throw unavailable();
      const changed = await tx.query(
        vaccine
          ? "UPDATE vaccinations SET avatar_version=$3 WHERE owner_id=$1 AND pet_id=$2 AND id=$4"
          : "UPDATE pets SET avatar_version=$3,updated_at=clock_timestamp() WHERE owner_id=$1 AND id=$2",
        vaccine ? [owner.id, id, version, vaccine] : [owner.id, id, version],
      );
      if (!changed.rowCount) throw missing();
      return { avatarVersion: version };
    });
  }
  async link(token: string, id: string, size: Size, vaccine?: string) {
    const version = await this.current(token, id, vaccine);
    if (!version) throw new ApiError(404, "AVATAR_NOT_FOUND");
    if (!this.store) throw unavailable();
    try {
      return await this.store.link(objectKey(version, size));
    } catch {
      throw unavailable();
    }
  }
  clear(token: string, id: string, vaccine?: string) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await requireOwnedPet(tx, owner.id, id, true);
      const changed = await tx.query(
        vaccine
          ? "UPDATE vaccinations SET avatar_version=NULL WHERE owner_id=$1 AND pet_id=$2 AND id=$3"
          : "UPDATE pets SET avatar_version=NULL,updated_at=clock_timestamp() WHERE owner_id=$1 AND id=$2",
        vaccine ? [owner.id, id, vaccine] : [owner.id, id],
      );
      if (!changed.rowCount) throw missing();
    });
  }
}

export async function cleanupAvatars(db: Database, store: AvatarStore) {
  let deleted = 0,
    failed = 0;
  for (let n = 0; n < 50; n++) {
    const version = await db.transaction(
      async (tx) =>
        (
          await tx.query<{
            version: string;
          }>(`UPDATE avatar_cleanup SET due_at=clock_timestamp()+interval '5 minutes'
 WHERE version=(SELECT version FROM avatar_cleanup WHERE due_at<=clock_timestamp()
 ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING version`)
        ).rows[0]?.version,
    );
    if (!version) break;
    try {
      for (const size of ["full", "thumb"] as const)
        await store.remove(objectKey(version, size));
      await db.pool.query("DELETE FROM avatar_cleanup WHERE version=$1", [
        version,
      ]);
      deleted++;
    } catch {
      failed++;
    }
  }
  return { deleted, failed };
}
