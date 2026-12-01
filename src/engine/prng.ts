/**
 * Seeded PRNG — mulberry32. Chaos injections (dupes multipliers, disconnect
 * points, reorder shuffles, slow delays) are derived from this so a fixed
 * --seed reproduces the exact same chaos run. Default seed: 42.
 */

export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic integer in [minIncl, maxIncl]. */
export function rngInt(rand: Rng, minIncl: number, maxIncl: number): number {
  return minIncl + Math.floor(rand() * (maxIncl - minIncl + 1));
}

/** Deterministic in-place Fisher–Yates shuffle. */
export function shuffle<T>(items: T[], rand: Rng): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
