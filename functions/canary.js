'use strict';
// Step 0 DNR enforcement canary endpoints (plan §4.8.1, owner decision D8: canary host
// myexodus-53804.web.app). Unauthenticated by design — no account data. Health echoes the
// caller-supplied challenge; the probe returns 204 only when the request reaches the server,
// so a DNR block of the probe path is observable from the extension background.

const { onRequest } = require('firebase-functions/v2/https');

const REGION = 'us-central1';
const OPTS = { region: REGION, memory: '256MiB', timeoutSeconds: 10, minInstances: 0, maxInstances: 10 };

function baseHeaders(res) {
  res.set('Cache-Control', 'no-store');
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'content-type');
}

const canaryHealth = onRequest(OPTS, (req, res) => {
  baseHeaders(res);
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'GET') { res.status(405).end(); return; }
  const challenge = typeof req.query.challenge === 'string' ? req.query.challenge : '';
  res.status(200).type('text/plain').send(challenge);
});

const canaryProbe = onRequest(OPTS, (req, res) => {
  baseHeaders(res);
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  res.status(204).end();
});

module.exports = { canaryHealth, canaryProbe };
