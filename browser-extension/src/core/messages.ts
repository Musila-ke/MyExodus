import type { SyncStatus } from './sync/coordinator.ts';

export const MESSAGE_GET_STATUS = 'MX_GET_STATUS';
export const MESSAGE_SYNC_NOW = 'MX_SYNC_NOW';

export type RuntimeMessage =
  | { type: typeof MESSAGE_GET_STATUS }
  | { type: typeof MESSAGE_SYNC_NOW };

export type SyncNowReason = SyncStatus | 'not_available';

export interface SyncNowResult {
  ok: boolean;
  reason?: SyncNowReason;
}

export function isRuntimeMessage(value: unknown): value is RuntimeMessage {
  if (value === null || typeof value !== 'object') return false;
  const type = (value as { type?: unknown }).type;
  return type === MESSAGE_GET_STATUS || type === MESSAGE_SYNC_NOW;
}
