'use strict';
// Structured backend logs for the browser extension API (ADR #349 gate #5, plan §14.2):
// closed-vocabulary event tokens; ids hashed; never a capability, ticket, token or body.

const { logger } = require('firebase-functions');
const { sha256Hex } = require('./crypto');

function hashForLog(value) {
  return sha256Hex(Buffer.from(String(value), 'utf8')).slice(0, 12);
}

/** deps.log is an injectable {info, warn, error} sink (tests); production uses Cloud Logging. */
function logEvent(deps, level, event, fields) {
  const payload = { area: 'browserApi', event, ...(fields || {}) };
  const sink = deps && deps.log;
  if (sink && typeof sink[level] === 'function') {
    sink[level](event, payload);
    return;
  }
  if (typeof logger[level] === 'function') logger[level](event, payload);
}

module.exports = { hashForLog, logEvent };
