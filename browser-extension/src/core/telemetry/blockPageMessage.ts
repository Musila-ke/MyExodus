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

// Owner directive 2026-12-31 (Decision 12 amendment): a personal-rule block reports the
// blocked site's host — the same lowercase domain contract the compiler accepts.
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_NUMERIC_RE = /^[0-9]+$/;

export function isTelemetryHost(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) return false;
  const labels = value.split('.');
  if (labels.length < 2) return false;
  let allNumeric = true;
  for (const label of labels) {
    if (!HOST_LABEL_RE.test(label)) return false;
    if (!HOST_NUMERIC_RE.test(label)) allNumeric = false;
  }
  return !allNumeric;
}

export interface BlockPageContextRequest {
  type: typeof BLOCK_PAGE_CONTEXT_MESSAGE;
  category: TelemetryCategory;
  host?: string;
}

export interface BlockPageViewMessage {
  type: typeof BLOCK_PAGE_VIEW_MESSAGE;
  category: TelemetryCategory;
  clientEventId: string;
  host?: string;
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
  // The host rides only on personal-rule reports; any other category with a host is invalid.
  let host: string | undefined;
  if (record.host !== undefined) {
    if (record.category !== 'personal_rule' || !isTelemetryHost(record.host)) return null;
    host = record.host;
  }
  if (record.type === BLOCK_PAGE_CONTEXT_MESSAGE) {
    return host === undefined
      ? { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: record.category }
      : { type: BLOCK_PAGE_CONTEXT_MESSAGE, category: record.category, host };
  }
  if (record.type === BLOCK_PAGE_VIEW_MESSAGE) {
    if (typeof record.clientEventId !== 'string' || !UUID_RE.test(record.clientEventId)) return null;
    return host === undefined
      ? { type: BLOCK_PAGE_VIEW_MESSAGE, category: record.category, clientEventId: record.clientEventId }
      : { type: BLOCK_PAGE_VIEW_MESSAGE, category: record.category, clientEventId: record.clientEventId, host };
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
  host?: string,
): string | null {
  const suffix = host === undefined ? '' : `:${host}`;
  const tabId = sender.tab?.id;
  if (typeof tabId === 'number' && Number.isSafeInteger(tabId) && tabId >= 0) {
    return `tab:${tabId}:${category}:${policyRevision}${suffix}`;
  }
  if (typeof sender.documentId === 'string' && sender.documentId.length > 0) {
    return `doc:${sender.documentId}:${category}:${policyRevision}${suffix}`;
  }
  return null;
}

export function isCategoryActiveInPolicy(
  policy: PolicySnapshot,
  category: TelemetryCategory,
  trustedServerNowMs: number | null,
  host?: string,
): boolean {
  if (category === 'personal_rule') {
    if (policy.personalRestrictions.length === 0) return false;
    const matching = host === undefined
      ? policy.personalRestrictions
      : policy.personalRestrictions.filter((restriction) => restriction.domain === host);
    if (matching.length === 0) return false;
    if (trustedServerNowMs === null) return true;
    return matching.some(
      (restriction) =>
        restriction.expiresAtUtc === null || !(Date.parse(restriction.expiresAtUtc) <= trustedServerNowMs),
    );
  }
  return policy.categoryToggles[category] === true;
}
