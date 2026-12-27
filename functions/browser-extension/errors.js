'use strict';
// Error contract for the browser extension API (plan §4.11 / §8.7): HTTP status plus the
// exact { error: { code, message, retryable, correlationId } } body. Error responses never
// carry a server-time value.

// code → [httpStatus, safe user-facing message]. Messages never leak internals.
const ERRORS = {
  MALFORMED_REQUEST: [400, 'The request was malformed.'],
  VALIDATION_FAILED: [400, 'One or more request fields were invalid.'],
  SAS_NOT_CONFIRMED: [400, 'Pairing requires explicit SAS confirmation.'],
  METHOD_NOT_ALLOWED: [405, 'This method is not supported for this route.'],
  UNAUTHENTICATED: [401, 'Sign in is required.'],
  TOKEN_INVALID: [401, 'The sign-in session is invalid or expired.'],
  TICKET_INVALID: [401, 'The request ticket is invalid.'],
  TICKET_EXPIRED: [401, 'The request ticket has expired.'],
  DEVICE_PROOF_INVALID: [401, 'The device proof could not be verified.'],
  KEY_PROOF_INVALID: [401, 'The key proof could not be verified.'],
  PAIRING_CAPABILITY_INVALID: [401, 'The pairing capability is invalid.'],
  FORBIDDEN: [403, 'This account cannot access this resource.'],
  SCOPE_NOT_PERMITTED: [403, 'This ticket scope does not permit this route.'],
  REAUTH_REQUIRED: [403, 'Sign in again to change the browser policy key.'],
  ACCOUNT_DELETING: [403, 'This account is being deleted.'],
  PROFILE_NOT_ACTIVE: [403, 'This account is not active.'],
  NOT_FOUND: [404, 'The requested resource was not found.'],
  IDEMPOTENCY_CONFLICT: [409, 'This request ID was already used for a different request.'],
  POLICY_REVISION_CONFLICT: [409, 'The policy revision conflicts with the stored revision.'],
  PAIRING_CONSUMED: [409, 'This pairing session has already been used.'],
  PAIRING_EXPIRED: [409, 'This pairing session has expired.'],
  PAIRING_STATE_INVALID: [409, 'This pairing session is not in the required state.'],
  POLICY_KEY_CONFLICT: [409, 'The policy key conflicts with the registered key.'],
  UNPAIR_REQUEST_INVALID: [409, 'The unpair request is unknown or no longer pending.'],
  DEVICE_STATE_CONFLICT: [409, 'The device is not in the required state.'],
  RECEIPT_MISMATCH: [409, 'The receipt does not match the revocation record.'],
  REPLAY_DETECTED: [409, 'A replayed request was detected.'],
  POLICY_REVISION_INTEGRITY_CONFLICT: [409, 'The policy revision conflicts with the stored policy digest.'],
  DEVICE_REVOKED: [410, 'This browser device has been revoked.'],
  POLICY_ENVELOPE_INVALID: [422, 'The policy envelope metadata is invalid.'],
  POLICY_CAPACITY_EXCEEDED: [422, 'The policy envelope exceeds the size limit.'],
  TELEMETRY_BATCH_TOO_LARGE: [422, 'The telemetry batch exceeds the per-batch limit.'],
  TELEMETRY_DAILY_CAP: [422, 'The telemetry daily limit was reached.'],
  RATE_LIMITED: [429, 'Too many requests. Try again later.'],
  SERVICE_UNAVAILABLE: [503, 'The service is temporarily unavailable.'],
};

class ApiError extends Error {
  constructor(code, options = {}) {
    if (!ERRORS[code]) throw new Error(`unknown API error code: ${code}`);
    super(code);
    this.code = code;
    this.status = ERRORS[code][0];
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
  }
}

function errorBody(code, correlationId) {
  const [status, message] = ERRORS[code];
  return {
    status,
    body: {
      error: {
        code,
        message,
        retryable: status === 429 || status === 503,
        correlationId,
      },
    },
  };
}

module.exports = { ERRORS, ApiError, errorBody };
