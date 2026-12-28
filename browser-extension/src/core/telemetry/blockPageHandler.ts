// Background side of the block-page message contract (plan §4.13, §8.12): sender/frame
// validation, committed-policy lookup, dedupe/attribution and the accepted report. The
// page never supplies a policy revision; invalid messages bump a bounded diagnostic
// counter and never reach the outbox.
import type { BrowserApiLike, MessageSenderLike } from '../browser.ts';
import type { FetchLike } from '../api/client.ts';
import { PUBLIC_CONFIG } from '../config.ts';
import { POLICY_CURRENT_ID, readVerifiedPolicyRecord } from '../policy/store.ts';
import { getDatabase } from '../persistence/database.ts';
import { estimateServerTimeMs, readSyncState } from '../sync/state.ts';
import {
  blockPageDedupeKey,
  isBlockPageSender,
  isCategoryActiveInPolicy,
  parseBlockPageMessage,
  BLOCK_PAGE_CONTEXT_MESSAGE,
} from './blockPageMessage.ts';
import { readTelemetryConsent } from './consent.ts';
import { bumpTelemetryDiagnostic, recordBlockPageView } from './outbox.ts';

export type BlockPageHandlerResult =
  | { ok: true; policyRevision: string }
  | { ok: true; counted: true }
  | { ok: true; counted: false; reason: 'duplicate' | 'rate_limited' | 'private_window' }
  | { ok: false; error: string };

export interface BlockPageHandlerOptions {
  openDb?: () => Promise<IDBDatabase>;
  nowMs?: () => number;
  sender?: MessageSenderLike;
  fetchImpl?: FetchLike;
}

export async function handleBlockPageMessage(
  api: BrowserApiLike,
  message: unknown,
  options: BlockPageHandlerOptions = {},
): Promise<BlockPageHandlerResult> {
  const openDb = options.openDb ?? getDatabase;
  const nowMs = options.nowMs ?? (() => Date.now());
  let db: IDBDatabase;
  try {
    db = await openDb();
  } catch {
    return { ok: false, error: 'storage_unavailable' };
  }
  const bump = (kind: 'invalidMessage' | 'unsupportedAttribution'): Promise<void> =>
    bumpTelemetryDiagnostic(db, kind).catch(() => undefined);

  const parsed = parseBlockPageMessage(message);
  if (parsed === null) {
    await bump('invalidMessage');
    return { ok: false, error: 'invalid_message' };
  }
  const sender = options.sender;
  if (!isBlockPageSender(sender, api.runtime.id, api.runtime.getURL('blocked.html')) || sender === undefined) {
    await bump('invalidMessage');
    return { ok: false, error: 'invalid_sender' };
  }

  let record;
  try {
    record = await readVerifiedPolicyRecord(db, POLICY_CURRENT_ID);
  } catch {
    return { ok: false, error: 'storage_unavailable' };
  }
  if (record === null) return { ok: false, error: 'policy_not_committed' };

  const localNow = nowMs();
  const trustedServerNowMs = estimateServerTimeMs(await readSyncState(db), localNow);
  if (!isCategoryActiveInPolicy(record.policy, parsed.category, trustedServerNowMs)) {
    return { ok: false, error: 'category_inactive' };
  }
  if (parsed.type === BLOCK_PAGE_CONTEXT_MESSAGE) {
    return { ok: true, policyRevision: record.revision };
  }
  // Plan §4.8 / FR-20: private-window activity is never counted or reported, even when the
  // user has manually enabled the extension in private windows.
  if (sender.tab?.incognito === true) {
    return { ok: true, counted: false, reason: 'private_window' };
  }

  const consent = await readTelemetryConsent(api.permissions, PUBLIC_CONFIG.browserFamily);
  if (!consent) return { ok: false, error: 'consent_disabled' };
  const dedupeKey = blockPageDedupeKey(sender, parsed.category, record.revision);
  if (dedupeKey === null) {
    await bump('unsupportedAttribution');
    return { ok: false, error: 'attribution_unavailable' };
  }
  const result = await recordBlockPageView(db, {
    policyRevision: record.revision,
    categoryId: parsed.category,
    dedupeKey,
    nowLocalMs: localNow,
    trustedServerNowMs,
  });
  if (result === 'counted') return { ok: true, counted: true };
  if (result === 'duplicate') return { ok: true, counted: false, reason: 'duplicate' };
  if (result === 'rate_limited') return { ok: true, counted: false, reason: 'rate_limited' };
  return { ok: false, error: 'storage_unavailable' };
}
