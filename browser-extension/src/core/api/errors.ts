// Client-side error contract for browser API calls (plan §4.11, §8.7). Server error
// responses map onto the same class with the VPS code, status and correlation ID.

export const CLIENT_ERROR_CODES = [
  'NETWORK_FAILURE',
  'TIMEOUT',
  'INVALID_RESPONSE',
  'TICKET_MISMATCH',
  'REVOCATION_SCOPE_NOT_PERMITTED',
  'INVALID_REQUEST',
] as const;
export type ClientErrorCode = (typeof CLIENT_ERROR_CODES)[number];

export interface BrowserApiErrorInit {
  status?: number | null;
  retryable?: boolean;
  correlationId?: string | null;
  retryAfterSeconds?: number | null;
}

export class BrowserApiError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly retryable: boolean;
  readonly correlationId: string | null;
  readonly retryAfterSeconds: number | null;

  constructor(code: string, init: BrowserApiErrorInit = {}) {
    super(code);
    this.name = 'BrowserApiError';
    this.code = code;
    this.status = init.status ?? null;
    this.retryable = init.retryable ?? false;
    this.correlationId = init.correlationId ?? null;
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
  }
}
