const MIN_LENGTH = 12;
/** bcrypt only uses the first 72 bytes, so a longer password would silently be truncated. */
const MAX_BYTES = 72;
const MIN_DISTINCT_CHARACTERS = 6;
const COMMON = new Set([
  "password1234",
  "password12345",
  "123456789012",
  "qwertyuiop12",
  "administrator",
  "welcome12345",
]);

/** Returns a reason the password is unacceptable, or null. Used for every newly set password. */
export function passwordPolicyViolation(password: unknown): string | null {
  if (typeof password !== "string") return "password must be text";
  if (password.length < MIN_LENGTH) return `password must be at least ${MIN_LENGTH} characters`;
  if (Buffer.byteLength(password, "utf8") > MAX_BYTES) return `password must be at most ${MAX_BYTES} bytes`;
  if (new Set(password).size < MIN_DISTINCT_CHARACTERS) return "password uses too few distinct characters";
  if (COMMON.has(password.toLowerCase())) return "password is too common";
  return null;
}

export function assertPasswordStrength(password: unknown): asserts password is string {
  const violation = passwordPolicyViolation(password);
  if (violation) throw new Error(violation);
}
