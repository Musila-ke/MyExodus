// Block-page runtime message contract (plan §4.13, §8.12): fixed category enum, strict
// message parsers, top-frame extension-sender validation and attribution keys. The page
// never supplies a policy revision; the background reads its committed policy record.
import type { MessageSenderLike } from '../browser.ts';
import type { PolicySnapshot } from '../crypto/policy.ts';
import { UUID_RE } from '../crypto/schema.ts';

export const BLOCK_PAGE_CONTEXT_MESSAGE = 'GET_BLOCK_PAGE_CONTEXT';
export const BLOCK_PAGE_VIEW_MESSAGE = 'BLOCK_PAGE_VIEW';

// Matches the backend telemetry category set (functions/browser-extension/validators.js).
export const TELEMETRY_CATEGORIES = ['adult', 'gambling', 'social', 'personal_rule'] as const;
export type TelemetryCategory = (typeof TELEMETRY_CATEGORIES)[number];

export function isTelemetryCategory(value: unknown): value is TelemetryCategory {
  return typeof value === 'string' && (TELEMETRY_CATEGORIES as readonly string[]).includes(value);
}

export interface BlockPageContextRequest {
  type: typeof BLOCK_PAGE_CONTEXT_MESSAGE;
  category: TelemetryCategory;
}

export interface BlockPageViewMessage {
  type: typeof BLOCK_PAGE_VIEW_MESSAGE;
  category: TelemetryCategory;
  clientEventId: string;
}

export type BlockPageMessage = BlockPageContextRequest | BlockPageViewMessage;

// Envelope match by type only: structurally invalid block-page messages still reach the
// handler so it can record the bounded diagnostic counter instead of silently dropping.
export function isBlockPageMessageEnvelope(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const type = (value as { type?: unknown }).type;
  return type === BLOCK_PAGE_CONTEXT_MESSAGE || type === BLOCK_PAGE_VIEW_MESSAGE;
}

export function parseBlockPageMessage(value: unknown): BlockPageMessage | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!isTelemetryCategory(record.category)) return null;
  if (record.type === BLOCK_PAGE_CONTEXT_MESSAGE) {
    return { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: record.category };
  }
  if (record.type === BLOCK_PAGE_VIEW_MESSAGE) {
    if (typeof record.clientEventId !== 'string' || !UUID_RE.test(record.clientEventId)) return null;
    return { type: BLOCK_PAGE_VIEW_MESSAGE, category: record.category, clientEventId: record.clientEventId };
  }
  return null;
}

export function isBlockPageSender(
  sender: MessageSenderLike | undefined,
  extensionId: string,
  blockedPageUrl: string,
): boolean {
  if (sender === undefined || sender === null) return false;
  if (sender.id !== extensionId) return false;
  if (sender.frameId !== 0) return false;
  if (typeof sender.url !== 'string') return false;
  const withoutQueryOrHash = sender.url.split('#')[0].split('?')[0];
  return withoutQueryOrHash === blockedPageUrl;
}

export function blockPageDedupeKey(
  sender: MessageSenderLike,
  category: TelemetryCategory,
  policyRevision: string,
): string | null {
  const tabId = sender.tab?.id;
  if (typeof tabId === 'number' && Number.isSafeInteger(tabId) && tabId >= 0) {
    return `tab:${tabId}:${category}:${policyRevision}`;
  }
  if (typeof sender.documentId === 'string' && sender.documentId.length > 0) {
    return `doc:${sender.documentId}:${category}:${policyRevision}`;
  }
  return null;
}

export function isCategoryActiveInPolicy(
  policy: PolicySnapshot,
  category: TelemetryCategory,
  trustedServerNowMs: number | null,
): boolean {
  if (category === 'personal_rule') {
    if (policy.personalRestrictions.length === 0) return false;
    if (trustedServerNowMs === null) return true;
    return policy.personalRestrictions.some(
      (restriction) =>
        restriction.expiresAtUtc === null || !(Date.parse(restriction.expiresAtUtc) <= trustedServerNowMs),
    );
  }
  return policy.categoryToggles[category] === true;
}
