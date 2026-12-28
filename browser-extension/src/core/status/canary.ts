// Enforcement canary self-test (plan §4.8.1; Revision 2.1 §2.3, §3): the permanent DNR block
// rule for the canary host is exercised by a background fetch sequence — health echo, probe,
// health echo again. `passed` requires the exact qualified blocked-fetch error recorded for
// the browser family during Step 0; an arbitrary network error is `unknown`, never `passed`.
import { fetchCanaryUrl, type CanaryFetchOutcome, type FetchLike } from '../api/client.ts';
import type { BrowserFamily } from '../config.ts';
import { bytesToHex } from '../crypto/encoding.ts';
import { readStoredStatus, writeStoredStatus } from '../persistence/repositories.ts';
import type { EnforcementSelfTest } from './dimensions.ts';

export const CANARY_HEALTH_PATH = '/_mx/health';
export const CANARY_PROBE_PATH = '/_mx/dnr-probe';
export const CANARY_CHALLENGE_BYTES = 32;

// Step 0 REPORT.md qualified blocked-fetch errors (chromium family + Opera; Firefox).
export const CANARY_QUALIFIED_BLOCK_ERROR: Record<BrowserFamily, string> = {
  chromium: 'Failed to fetch',
  firefox: 'NetworkError when attempting to fetch resource.',
};

export interface CanaryRunResult {
  result: EnforcementSelfTest;
  atLocalMs: number;
}

export interface CanaryOutcomeInput {
  family: BrowserFamily;
  challenge: string;
  health1: CanaryFetchOutcome;
  probe: CanaryFetchOutcome;
  health2: CanaryFetchOutcome;
}

export function createCanaryChallenge(fill?: (bytes: Uint8Array) => void): string {
  const bytes = new Uint8Array(CANARY_CHALLENGE_BYTES);
  if (fill !== undefined) fill(bytes);
  else crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function healthEchoes(outcome: CanaryFetchOutcome, challenge: string): boolean {
  return outcome.ok && outcome.status === 200 && outcome.body === challenge;
}

export function classifyCanaryOutcome(input: CanaryOutcomeInput): EnforcementSelfTest {
  if (input.probe.ok) return 'failed';
  if (!healthEchoes(input.health1, input.challenge) || !healthEchoes(input.health2, input.challenge)) {
    return 'unknown';
  }
  if (
    input.probe.errorName === 'TypeError' &&
    input.probe.errorMessage === CANARY_QUALIFIED_BLOCK_ERROR[input.family]
  ) {
    return 'passed';
  }
  return 'unknown';
}

export interface CanaryRunnerInput {
  canaryBaseUrl: string;
  family: BrowserFamily;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  challenge?: string;
  nowMs?: () => number;
}

export async function runEnforcementCanary(input: CanaryRunnerInput): Promise<CanaryRunResult> {
  const base = input.canaryBaseUrl.replace(/\/+$/, '');
  const challenge = input.challenge ?? createCanaryChallenge();
  const query = encodeURIComponent(challenge);
  const run = (path: string): Promise<CanaryFetchOutcome> =>
    fetchCanaryUrl({
      url: `${base}${path}?challenge=${query}`,
      ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
  const health1 = await run(CANARY_HEALTH_PATH);
  const probe = await run(CANARY_PROBE_PATH);
  const health2 = await run(CANARY_HEALTH_PATH);
  const result = classifyCanaryOutcome({ family: input.family, challenge, health1, probe, health2 });
  return { result, atLocalMs: (input.nowMs ?? (() => Date.now()))() };
}

export async function recordCanaryOutcome(db: IDBDatabase, outcome: CanaryRunResult): Promise<void> {
  const stored = await readStoredStatus(db);
  await writeStoredStatus(db, {
    ...stored,
    enforcementSelfTest: outcome.result,
    enforcementSelfTestAtMs: outcome.atLocalMs,
  });
}
