// Ids and secrets. Secrets are only ever stored as SHA-256 hashes.

const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"; // no l, o, 0, 1

export function randomString(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += ALPHABET[b & 31];
  return out;
}

export const newId = (prefix: string) => `${prefix}_${randomString(10)}`;
export const newGroupId = () => randomString(12);
export const newSecret = () => randomString(26); // 130 bits

export async function hashSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Tokens look like `<groupId>.<secret>` (share link) or `qck_<groupId>.<secret>` (agent key).
 * The group id tells the Worker which Durable Object to route to.
 */
export function parseToken(raw: string | undefined | null): { gid: string; secret: string } | null {
  if (!raw) return null;
  const m = /^(?:qck_)?([a-z2-9]{12})\.([a-z2-9]{26})$/.exec(raw.trim());
  return m ? { gid: m[1], secret: m[2] } : null;
}
