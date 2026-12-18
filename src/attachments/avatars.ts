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
type PhotoTarget = { kind: "vaccination" | "medicalNote"; id: string };
const photoTarget = {
  vaccination: { table: "vaccinations", updated: "" },
  medicalNote: {
    table: "medical_notes",
    updated: ",photo_revision=photo_revision+1,updated_at=clock_timestamp()",
  },
} as const;
export class Avatars {
  constructor(
    private readonly auth: AuthService,
    private readonly store?: AvatarStore,
  ) {}
  private current(
    token: string,
    id: string,
    target?: PhotoTarget,
    write = false,
  ) {
    return this.auth.asOwner(token, async (tx, owner) => {
      if (write) await requireOwnedPet(tx, owner.id, id, true);
      const row = (
        await tx.query<{
          avatar_version: string | null;
          photo_revision: string | null;
        }>(
          target
            ? `SELECT avatar_version,${target.kind === "medicalNote" ? "photo_revision" : "NULL::bigint AS photo_revision"}
               FROM ${photoTarget[target.kind].table} WHERE owner_id=$1 AND pet_id=$2 AND id=$3`
            : "SELECT avatar_version,NULL::bigint AS photo_revision FROM pets WHERE owner_id=$1 AND id=$2",
          target ? [owner.id, id, target.id] : [owner.id, id],
        )
      ).rows[0];
      if (!row) throw missing();
      return row;
    });
  }
  async replace(
    token: string,
    id: string,
    body: Buffer,
    mime: string,
    target?: PhotoTarget,
  ) {
    const source = await this.current(token, id, target, true);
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
    // the pointer atomically. For notes, a newer committed clear or upload
    // wins; rollback keeps a superseded staged pair eligible for cleanup.
    return this.auth.asOwner(token, async (tx, owner) => {
      await requireOwnedPet(tx, owner.id, id, true);
      const claimed = await tx.query(
        "DELETE FROM avatar_cleanup WHERE version=$1 AND due_at>clock_timestamp()",
        [version],
      );
      if (!claimed.rowCount) throw unavailable();
      const changed = await tx.query(
        target
          ? `UPDATE ${photoTarget[target.kind].table} SET avatar_version=$3${photoTarget[target.kind].updated}
             WHERE owner_id=$1 AND pet_id=$2 AND id=$4${target.kind === "medicalNote" ? " AND photo_revision=$5::bigint" : ""}`
          : "UPDATE pets SET avatar_version=$3,updated_at=clock_timestamp() WHERE owner_id=$1 AND id=$2",
        [
          owner.id,
          id,
          version,
          ...(target ? [target.id] : []),
          ...(target?.kind === "medicalNote" ? [source.photo_revision] : []),
        ],
      );
      if (!changed.rowCount) {
        if (target?.kind === "medicalNote") {
          const existing = await tx.query(
            "SELECT 1 FROM medical_notes WHERE owner_id=$1 AND pet_id=$2 AND id=$3",
            [owner.id, id, target.id],
          );
          if (existing.rowCount)
            throw new ApiError(409, "MEDICAL_NOTE_PHOTO_CONFLICT");
        }
        throw missing();
      }
      return { avatarVersion: version };
    });
  }
  async link(token: string, id: string, size: Size, target?: PhotoTarget) {
    const { avatar_version: version } = await this.current(token, id, target);
    if (!version) throw new ApiError(404, "AVATAR_NOT_FOUND");
    if (!this.store) throw unavailable();
    try {
      return await this.store.link(objectKey(version, size));
    } catch {
      throw unavailable();
    }
  }
  clear(token: string, id: string, target?: PhotoTarget) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await requireOwnedPet(tx, owner.id, id, true);
      const changed = await tx.query(
        target
          ? `UPDATE ${photoTarget[target.kind].table} SET avatar_version=NULL${photoTarget[target.kind].updated} WHERE owner_id=$1 AND pet_id=$2 AND id=$3`
          : "UPDATE pets SET avatar_version=NULL,updated_at=clock_timestamp() WHERE owner_id=$1 AND id=$2",
        target ? [owner.id, id, target.id] : [owner.id, id],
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
