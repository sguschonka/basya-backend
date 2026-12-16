import { OAuth2Client, TokenPayload } from "google-auth-library";
import { emailAddress } from "../contracts.js";

export interface GoogleIdentity {
  sub: string;
  email: string;
  nonce?: string;
}

export interface GoogleVerifier {
  verify(idToken: string): Promise<GoogleIdentity | null>;
}

export function verifiedGoogleIdentity(
  claims: TokenPayload | undefined,
  clientIds: readonly string[],
  now: number,
): GoogleIdentity | null {
  if (
    !claims ||
    !["https://accounts.google.com", "accounts.google.com"].includes(
      claims.iss,
    ) ||
    !clientIds.includes(claims.aud) ||
    (claims.azp !== undefined && !clientIds.includes(claims.azp)) ||
    !Number.isSafeInteger(claims.exp) ||
    claims.exp <= now ||
    !Number.isSafeInteger(claims.iat) ||
    claims.iat > now + 60 ||
    claims.iat >= claims.exp ||
    claims.email_verified !== true ||
    typeof claims.sub !== "string" ||
    !/^[\x21-\x7e]{1,255}$/u.test(claims.sub)
  )
    return null;

  const email = emailAddress.safeParse(claims.email);
  if (!email.success) return null;
  const nonce = (claims as TokenPayload & { nonce?: unknown }).nonce;
  return {
    sub: claims.sub,
    email: email.data,
    ...(typeof nonce === "string" && /^[A-Za-z0-9_-]{43}$/u.test(nonce)
      ? { nonce }
      : {}),
  };
}

export function googleVerifier(clientIds: string[]): GoogleVerifier {
  const client = new OAuth2Client({
    transporterOptions: { timeout: 4500, retry: false },
  });
  return {
    async verify(idToken) {
      try {
        const ticket = await client.verifyIdToken({
          idToken,
          audience: clientIds,
        });
        return verifiedGoogleIdentity(
          ticket.getPayload(),
          clientIds,
          Math.floor(Date.now() / 1000),
        );
      } catch {
        return null;
      }
    },
  };
}
