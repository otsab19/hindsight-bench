/** Wilson score interval for a proportion (95% by default): better than ±1.96·SE on small samples. */
export function wilsonInterval(
  successes: number,
  total: number,
  z = 1.96,
): { low: number; high: number } {
  if (total === 0) return { low: 0, high: 1 };
  const p = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const centre = (p + z2 / (2 * total)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denominator;
  return { low: Math.max(0, centre - margin), high: Math.min(1, centre + margin) };
}

function logChoose(n: number, k: number): number {
  let result = 0;
  for (let i = 1; i <= k; i += 1) result += Math.log(n - k + i) - Math.log(i);
  return result;
}

/**
 * Exact McNemar test on paired outcomes: `fixed` tasks only the new variant solves, `regressed`
 * tasks only the old one solves. Two-sided p-value (binomial on the discordant pairs).
 */
export function mcnemarExact(fixed: number, regressed: number): number {
  const n = fixed + regressed;
  if (n === 0) return 1;
  const k = Math.min(fixed, regressed);
  let tail = 0;
  for (let i = 0; i <= k; i += 1) tail += Math.exp(logChoose(n, i) - n * Math.LN2);
  return Math.min(1, 2 * tail);
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

/**
 * pass@k: the chance at least one of k attempts passes, from n attempts with c passes
 * (unbiased estimator, Chen et al. 2021).
 */
export function passAtK(n: number, c: number, k: number): number {
  if (n - c < k) return 1;
  let product = 1;
  for (let i = n - c + 1; i <= n; i += 1) product *= 1 - k / i;
  return 1 - product;
}

/** A small seeded random generator (mulberry32): the same data always gives the same interval. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired bootstrap interval for the mean change `next - base` over items (tasks): resample the
 * items with replacement and take the percentiles of the mean change. Seeded, so reports are
 * reproducible.
 */
export function bootstrapMeanDiff(
  pairs: Array<{ base: number; next: number }>,
  { iterations = 4_000, confidence = 0.95, seed = 1 } = {},
): { low: number; high: number } | null {
  if (pairs.length < 2) return null;
  const random = seededRandom(seed);
  const diffs = pairs.map((pair) => pair.next - pair.base);
  const means: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0;
    for (let j = 0; j < diffs.length; j += 1)
      sum += diffs[Math.floor(random() * diffs.length)] as number;
    means.push(sum / diffs.length);
  }
  means.sort((a, b) => a - b);
  const tail = (1 - confidence) / 2;
  const at = (q: number) =>
    means[Math.min(means.length - 1, Math.max(0, Math.floor(q * means.length)))] as number;
  return { low: at(tail), high: at(1 - tail) };
}
