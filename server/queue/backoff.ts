/** Exponential backoff shared by every backend: base * 2^(attempt-1), optionally jittered downwards. */
export function backoffDelayMs(attempt: number, baseMs: number, jitter = 0, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempt));
  const exact = baseMs * 2 ** (n - 1);
  if (jitter <= 0) return exact;
  const j = Math.min(1, jitter);
  return Math.round(exact * (1 - j + j * random()));
}
