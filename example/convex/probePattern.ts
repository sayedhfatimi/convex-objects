/**
 * The backend probes' repeating byte pattern, shared by both sides: the
 * probe functions (`backendProbes.ts`) write it and the driver
 * (`example/scripts/backend-probes.ts`) checks an export's file against it.
 * No Convex functions here.
 */

/** Byte `i` of the pattern. */
export const patternByte = (i: number) => (i * 31 + 7) & 0xff;

/** Bytes `[from, from + length)` of the pattern. */
export function pattern(from: number, length: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(length);
  for (let i = 0; i < length; i++) b[i] = patternByte(from + i);
  return b;
}
