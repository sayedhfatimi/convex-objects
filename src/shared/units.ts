const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
};

const DURATION_UNITS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400,
};

/** `"2 GB"` is 2 000 000 000 bytes, `"2 GiB"` is 2 147 483 648; bare numbers are bytes. */
export function parseSize(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error(`invalid size: ${input}`);
    }
    return input;
  }
  const m = /^\s*(\d+(?:\.\d+)?)\s*([a-z]*)\s*$/i.exec(input);
  const unit = m ? (m[2] === "" ? "b" : m[2]?.toLowerCase()) : undefined;
  const factor = unit === undefined ? undefined : SIZE_UNITS[unit];
  if (!m || factor === undefined) throw new Error(`invalid size: "${input}"`);
  return Math.round(Number(m[1]) * factor);
}

/** A duration in seconds: `"30s"`, `"15m"`, `"1h"`, `"7d"`; bare numbers are seconds. Never zero. */
export function parseDuration(input: string | number): number {
  let seconds: number;
  if (typeof input === "number") {
    seconds = input;
  } else {
    const m = /^\s*(\d+(?:\.\d+)?)\s*([smhd]?)\s*$/i.exec(input);
    if (!m) throw new Error(`invalid duration: "${input}"`);
    seconds = Number(m[1]) * (DURATION_UNITS[m[2]?.toLowerCase() || "s"] ?? 1);
  }
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`invalid duration: "${input}"`);
  }
  return Math.round(seconds);
}

/**
 * Throws a plain `Error` for an `expiresAt` that is no finite time:
 * `v.number()` admits `NaN` and `±Infinity`, which no schedule can take.
 */
export function checkExpiresAt(expiresAt: number | null | undefined): void {
  if (typeof expiresAt === "number" && !Number.isFinite(expiresAt)) {
    throw new Error(
      `expiresAt must be a finite time (ms since the epoch), got ${expiresAt}`,
    );
  }
}
