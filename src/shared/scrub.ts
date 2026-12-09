// Ported from convex-email's src/component/credentials.ts (`redact`), same
// author, Apache-2.0: the encodings a provider may echo a secret back in.

const base64Bytes = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const base64 = (s: string): string => base64Bytes(new TextEncoder().encode(s));

const base64url = (b64: string): string =>
  b64.replace(/\+/g, "-").replace(/\//g, "_");

/**
 * The stretches of base64 that a secret contributes whatever surrounds it. A
 * secret embedded in a longer value (say `user:secret`) starts at byte offset
 * 0, 1 or 2 within a 3-byte group, and each offset encodes differently. For
 * offset k we encode k zero bytes plus the secret, then keep only the groups
 * that do not depend on neighbouring bytes: the first group is dropped when
 * k > 0 (it mixes in the unknown prefix bits) and so is the trailing partial
 * group (it depends on the bytes after the secret).
 */
function base64Cores(secret: string): string[] {
  const bytes = new TextEncoder().encode(secret);
  const cores: string[] = [];
  for (const k of [0, 1, 2]) {
    const padded = new Uint8Array(k + bytes.length);
    padded.set(bytes, k);
    const full = Math.floor(padded.length / 3);
    cores.push(base64Bytes(padded).slice(k === 0 ? 0 : 4, full * 4));
  }
  return cores;
}

/** Every form a secret is likely to take when a provider echoes it back. */
function secretForms(secret: string): string[] {
  if (secret.length < 8) return [secret];
  const b64 = base64(secret).replace(/=+$/, "");
  const cores = base64Cores(secret);
  const encoded = encodeURIComponent(secret);
  const escaped = JSON.stringify(secret).slice(1, -1);
  return [
    secret,
    b64,
    base64url(b64),
    ...cores,
    ...cores.map(base64url),
    encoded,
    encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    escaped,
    JSON.stringify(escaped).slice(1, -1),
  ];
}

/**
 * Provider text may echo a credential back, raw or encoded (base64 and
 * base64url, whole or embedded in a longer value; percent-encoded in either
 * hex case; JSON-escaped once or twice); scrub it before it is kept. Secrets
 * under 8 characters are removed verbatim only: their encodings are too
 * likely to match ordinary text.
 */
export function scrub(text: string, secrets: string[]): string {
  let out = text;
  const forms = [...new Set(secrets)].flatMap(secretForms);
  for (const form of [...new Set(forms)].sort((a, b) => b.length - a.length)) {
    if (form !== "") out = out.split(form).join("[redacted]");
  }
  return out;
}
