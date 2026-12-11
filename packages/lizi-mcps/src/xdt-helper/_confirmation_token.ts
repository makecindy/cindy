import { createHmac, randomBytes } from "node:crypto";

const CONFIRMATION_TOKEN_SECRET = randomBytes(32);

const PURPOSE_PATTERN = /^[a-z0-9_]+$/;

function sign(purpose: string, encoded: string): string {
  return createHmac("sha256", CONFIRMATION_TOKEN_SECRET)
    .update(`${purpose}.${encoded}`)
    .digest("hex")
    .slice(0, 24);
}

function assertPurpose(purpose: string): void {
  if (!PURPOSE_PATTERN.test(purpose)) {
    throw new Error(`invalid confirmation token purpose: ${purpose}`);
  }
}

export function encodeConfirmationToken(purpose: string, payload: unknown): string {
  assertPurpose(purpose);
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  return `v1.${purpose}.${encoded}.${sign(purpose, encoded)}`;
}

export function decodeConfirmationToken<T>(
  purpose: string,
  token: string,
  validate: (payload: unknown) => payload is T,
): T | null {
  assertPurpose(purpose);
  const [version, tokenPurpose, encoded, digest] = token.split(".");
  if (version !== "v1" || tokenPurpose !== purpose || !encoded || !digest) return null;
  if (digest !== sign(purpose, encoded)) return null;
  try {
    const payload: unknown = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    );
    return validate(payload) ? payload : null;
  } catch {
    return null;
  }
}
