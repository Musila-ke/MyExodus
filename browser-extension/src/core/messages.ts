import type { SyncStatus } from './sync/coordinator.ts';

export const MESSAGE_GET_STATUS = 'MX_GET_STATUS';
export const MESSAGE_SYNC_NOW = 'MX_SYNC_NOW';
export const MESSAGE_PAIRING_STATE = 'MX_PAIRING_STATE';
export const MESSAGE_PAIRING_START = 'MX_PAIRING_START';
export const MESSAGE_PAIRING_POLL = 'MX_PAIRING_POLL';
export const MESSAGE_PAIRING_CONFIRM = 'MX_PAIRING_CONFIRM';
export const MESSAGE_PAIRING_CANCEL = 'MX_PAIRING_CANCEL';
export const MESSAGE_UNPAIR_REQUEST = 'MX_UNPAIR_REQUEST';

export type RuntimeMessage =
  | { type: typeof MESSAGE_GET_STATUS }
  | { type: typeof MESSAGE_SYNC_NOW }
  | { type: typeof MESSAGE_PAIRING_STATE }
  | { type: typeof MESSAGE_PAIRING_START; browserLabel: string; rePair?: boolean }
  | { type: typeof MESSAGE_PAIRING_POLL }
  | { type: typeof MESSAGE_PAIRING_CONFIRM }
  | { type: typeof MESSAGE_PAIRING_CANCEL }
  | { type: typeof MESSAGE_UNPAIR_REQUEST };

export type SyncNowReason = SyncStatus | 'not_available';

export interface SyncNowResult {
  ok: boolean;
  reason?: SyncNowReason;
}

export function isRuntimeMessage(value: unknown): value is RuntimeMessage {
  if (value === null || typeof value !== 'object') return false;
  const record = value as { type?: unknown; browserLabel?: unknown; rePair?: unknown };
  if (record.type === MESSAGE_PAIRING_START) {
    return typeof record.browserLabel === 'string' &&
      (record.rePair === undefined || typeof record.rePair === 'boolean');
  }
  return record.type === MESSAGE_GET_STATUS ||
    record.type === MESSAGE_SYNC_NOW ||
    record.type === MESSAGE_PAIRING_STATE ||
    record.type === MESSAGE_PAIRING_POLL ||
    record.type === MESSAGE_PAIRING_CONFIRM ||
    record.type === MESSAGE_PAIRING_CANCEL ||
    record.type === MESSAGE_UNPAIR_REQUEST;
}
