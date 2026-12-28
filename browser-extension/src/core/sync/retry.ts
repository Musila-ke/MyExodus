// Sync retry backoff (plan §9 "VPS unavailable"): exponential with jitter starting at 2 s,
// capped at 6 h; a server Retry-After raises the floor inside the same cap.
export const SYNC_RETRY_BASE_MS = 2_000;
export const SYNC_RETRY_CAP_MS = 6 * 60 * 60 * 1000;

// attempt starts at 1 for the first retry. random must be in [0, 1).
export function computeRetryDelayMs(
  attempt: number,
  retryAfterSeconds: number | null = null,
  random: () => number = Math.random,
): number {
  const n = Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : 1;
  const rawRandom = random();
  const r = typeof rawRandom === 'number' && rawRandom >= 0 && rawRandom < 1 ? rawRandom : 0.5;
  const backoff = Math.min(SYNC_RETRY_CAP_MS, SYNC_RETRY_BASE_MS * 2 ** Math.min(n - 1, 32));
  const retryAfterMs =
    retryAfterSeconds !== null && Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.min(SYNC_RETRY_CAP_MS, retryAfterSeconds * 1000)
      : 0;
  const floor = Math.max(backoff, retryAfterMs);
  const jittered = Math.round(floor * (0.5 + 0.5 * r));
  return Math.min(SYNC_RETRY_CAP_MS, Math.max(retryAfterMs, jittered));
}
