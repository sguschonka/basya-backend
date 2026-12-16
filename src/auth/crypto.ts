import {
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { temporaryAuthFailure } from "../http/error.js";

// OWASP's 64 MiB scrypt profile, work=2 passes. Bound concurrent work per process.
const cost = { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 };
const prefix = "scrypt-v1";
const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;

export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

export function digestToken(token: string) {
  return createHash("sha256").update(token).digest();
}
export function isCanonicalToken(token: unknown): token is string {
  return (
    typeof token === "string" &&
    tokenPattern.test(token) &&
    Buffer.from(token, "base64url").toString("base64url") === token
  );
}
export function bearerToken(header: string | undefined): string | null {
  const token = /^Bearer ([A-Za-z0-9_-]+)$/iu.exec(header ?? "")?.[1];
  return isCanonicalToken(token) ? token : null;
}
export function scopedHash(
  secret: Buffer,
  purpose: string,
  ...parts: string[]
) {
  return createHmac("sha256", secret)
    .update(JSON.stringify([purpose, ...parts]))
    .digest();
}
export function equalsBuffer(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export class PasswordWork {
  private work = 0;
  private readonly dummy = [
    prefix,
    randomBytes(16).toString("hex"),
    randomBytes(32).toString("hex"),
  ].join("$");

  async hash(password: string) {
    const salt = randomBytes(16);
    const hash = await this.derive(password, salt);
    return [prefix, salt.toString("hex"), hash.toString("hex")].join("$");
  }
  async verify(
    password: string,
    record: string | null | undefined,
  ): Promise<boolean> {
    const supplied = record?.match(
      /^scrypt-v1\$([0-9a-f]{32})\$([0-9a-f]{64})$/u,
    );
    const [, salt, expected] = supplied ?? this.dummy.split("$");
    const actual = await this.derive(password, Buffer.from(salt!, "hex"));
    const equal = equalsBuffer(actual, Buffer.from(expected!, "hex"));
    return !!supplied && equal;
  }
  private async derive(password: string, salt: Buffer): Promise<Buffer> {
    if (this.work >= 2) throw temporaryAuthFailure();
    this.work++;
    try {
      return await new Promise((resolve, reject) => {
        scrypt(password, salt, 32, cost, (error, key) =>
          error ? reject(error) : resolve(key),
        );
      });
    } finally {
      this.work--;
    }
  }
}
