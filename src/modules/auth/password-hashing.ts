import * as bcrypt from "bcrypt";
import { randomBytes } from "node:crypto";

/** bcrypt cost for stored passwords; `prisma/seed.ts` uses the same value. */
export const BCRYPT_ROUNDS = 10;

/** DI token: hash of a random secret, compared when no account matches. */
export const DUMMY_PASSWORD_HASH = Symbol("DUMMY_PASSWORD_HASH");

/**
 * Runs once per process during Nest initialisation. A failure aborts startup
 * with a clear message instead of breaking logins for unknown emails later.
 */
export async function createDummyPasswordHash(
  hash: (data: string, rounds: number) => Promise<string> = bcrypt.hash,
): Promise<string> {
  try {
    return await hash(randomBytes(32).toString("hex"), BCRYPT_ROUNDS);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Login timing protection could not be initialised (dummy bcrypt hash): ${reason}`,
    );
  }
}

/**
 * Case-insensitive for ASCII letters only, matching the lowercase emails
 * `prisma/seed.ts` stores. Other characters are compared exactly, so no Unicode
 * case mapping or normalisation can make two identifiers collide.
 */
export function normalizeLoginEmail(email: string) {
  return email.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}
