import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import sharp from "sharp";
import { invalidInput } from "../http/error.js";

export type Size = "full" | "thumb";
export interface AvatarStore {
  put(key: string, body: Buffer): Promise<void>;
  link(key: string): Promise<string>;
  remove(key: string): Promise<void>;
}
export const objectKey = (version: string, size: Size) =>
  "avatars/" + version + "/" + size + ".webp";
export function avatarStorage(env: NodeJS.ProcessEnv): AvatarStore | undefined {
  const Bucket = env.AVATAR_BUCKET?.trim();
  if (!Bucket) return;
  const endpoint = env.AVATAR_S3_ENDPOINT;
  if (!env.AWS_REGION || (endpoint && new URL(endpoint).protocol !== "https:"))
    throw new Error("AVATAR_CONFIG");
  const client = new S3Client({
    region: env.AWS_REGION,
    endpoint,
    forcePathStyle: !!endpoint,
    maxAttempts: 2,
  });
  return {
    async put(Key, Body) {
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body,
          ContentType: "image/webp",
          CacheControl: "private, no-store",
        }),
        { abortSignal: AbortSignal.timeout(20000) },
      );
    },
    link(Key) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket, Key }), {
        expiresIn: 60,
      });
    },
    async remove(Key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key }), {
        abortSignal: AbortSignal.timeout(10000),
      });
    },
  };
}

export async function renderAvatar(body: Buffer, mime: string) {
  try {
    const image = sharp(body, {
      limitInputPixels: 24000000,
      failOn: "warning",
    });
    const metadata = await image.metadata();
    if (
      !["jpeg", "png", "webp"].includes(metadata.format) ||
      "image/" + metadata.format !== mime ||
      (metadata.pages ?? 1) !== 1
    )
      throw invalidInput();
    // Re-encode without embedded EXIF/GPS. Keep the wide original for the hero.
    const full = await image
      .rotate()
      .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 86 })
      .toBuffer();
    const thumb = await sharp(full)
      .resize(192, 192, { position: sharp.strategy.attention })
      .webp()
      .toBuffer();
    return { full, thumb };
  } catch {
    throw invalidInput();
  }
}
