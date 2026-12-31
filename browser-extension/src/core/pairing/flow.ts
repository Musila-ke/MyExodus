// Browser-side initial pairing state machine (plan §6.1 steps 1–11, §8.5, §8.7, §8.13):
// create a pairing session, expose the QR payload, poll Android approval, recompute the
// eight-digit SAS from the returned transcript, sign the completion challenge and pin the
// enrollment, device keys and initial verified policy in one IndexedDB transaction. The
// pairing capability and private keys stay in memory only and are never persisted.
import type { FetchLike, PairingCompleteRequestBody } from '../api/client.ts';
import { completePairingSession, createPairingSession, pollPairingSession } from '../api/client.ts';
import { BrowserApiError } from '../api/errors.ts';
import { createRequestId } from '../api/requestTicket.ts';
import type { PairingPollResponse } from '../api/schemas.ts';
import { verifyServerTimeProof } from '../api/timeProof.ts';
import type { BrowserFamily, PinnedKey } from '../config.ts';
import {
  DEVICE_KEYS_STORE,
  generateBrowserKeyMaterial,
  listDeviceKeyRecords,
  loadActiveDeviceKeys,
  type DeviceKeyRecord,
} from '../crypto/deviceKeys.ts';
import { utf8Encode } from '../crypto/encoding.ts';
import { canonicalize } from '../crypto/jcs.ts';
import type { JsonValue } from '../crypto/json.ts';
import { sha256HexOf, signDeviceMessage } from '../crypto/requestSigner.ts';
import { computeSasResult, SAS_PROTOCOL, sasTranscriptToJson, type SasTranscript } from '../crypto/sas.ts';
import { META_KEYS, readMeta, readStoredStatus, transactionDone } from '../persistence/repositories.ts';
import {
  POLICY_CURRENT_ID,
  POLICY_ENROLLMENT_ID,
  POLICY_PREVIOUS_ID,
  POLICY_STORE,
  putVerifiedPolicyInTransaction,
  type PolicyEnrollmentRecord,
  type VerifiedPolicyRecord,
} from '../policy/store.ts';
import { verifyPolicyEnvelope, type PolicyEnrollment, type PolicyVerifyResult } from '../policy/verify.ts';
import { CLEANUP_PENDING_STORE, isRevocationPending } from '../revocation/cleanup.ts';
import { OUTBOX_STORE, clearTelemetryInTransaction } from '../telemetry/outbox.ts';
import type { SyncStatus } from '../sync/coordinator.ts';
import {
  isSafeBrowserLabel,
  pairCompleteSigningMessage,
  pairingQrJson,
  sanitizeBrowserVersion,
  signingKeyFingerprintHex,
} from './protocol.ts';

export const PAIRING_PHASES = [
  'idle',
  'already_paired',
  'awaiting_scan',
  'approved',
  'completed',
  'cancelled',
  'expired',
  'failed',
] as const;
export type PairingPhase = (typeof PAIRING_PHASES)[number];

export interface PairingSnapshot {
  phase: PairingPhase;
  browserFamily: BrowserFamily;
  browserLabel: string | null;
  signingKeyFingerprintHex: string | null;
  qrPayload: string | null;
  expiresAtServerMs: number | null;
  remainingSeconds: number | null;
  sasCode: string | null;
  errorCode: string | null;
  syncStatus: SyncStatus | null;
  pairedDeviceId: string | null;
  pairedBrowserLabel: string | null;
}

export interface PairingFlowDeps {
  openDb: () => Promise<IDBDatabase>;
  browserFamily: BrowserFamily;
  apiBaseUrl: string;
  controlKey: PinnedKey;
  browserVersion: string;
  nowMs?: () => number;
  fetchImpl?: FetchLike;
  onPaired?: () => Promise<SyncStatus | null> | SyncStatus | null;
}

export interface PairingFlow {
  snapshot(): PairingSnapshot;
  state(): Promise<PairingSnapshot>;
  start(browserLabel: string, options?: { rePair?: boolean }): Promise<PairingSnapshot>;
  poll(): Promise<PairingSnapshot>;
  confirm(): Promise<PairingSnapshot>;
  cancel(): Promise<PairingSnapshot>;
}

interface CompletionAttempt {
  requestId: string;
  body: PairingCompleteRequestBody;
}

interface PendingPairing {
  sessionId: string;
  pairingCapability: string;
  serverNonce: string;
  deviceId: string;
  browserLabel: string;
  expiresAtServerMs: number;
  ecdhPrivateKey: CryptoKey;
  signingPrivateKey: CryptoKey;
  ecdhPublicKey: string;
  signingPublicKey: string;
  fingerprintHex: string;
  qrJson: string;
  phase: 'awaiting_scan' | 'approved';
  transcript: SasTranscript | null;
  transcriptJcs: string | null;
  sasCode: string | null;
  envelope: JsonValue | null;
  envelopeJcs: string | null;
  completion: CompletionAttempt | null;
}

function errorCodeOf(error: unknown): string {
  return error instanceof BrowserApiError ? error.code : 'UNEXPECTED';
}

export function createPairingFlow(deps: PairingFlowDeps): PairingFlow {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const fetchOption = deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {};

  let pending: PendingPairing | null = null;
  let phase: PairingPhase = 'idle';
  let browserLabel: string | null = null;
  let fingerprintHex: string | null = null;
  let errorCode: string | null = null;
  let syncStatus: SyncStatus | null = null;
  let clockAnchor: { serverTimeMs: number; localAtMs: number } | null = null;
  let pairedDeviceId: string | null = null;
  let pairedBrowserLabel: string | null = null;
  // Bumped by start/cancel/finish so an in-flight create response cannot revive a cancelled flow.
  let actionEpoch = 0;

  function remainingSecondsOf(active: PendingPairing): number | null {
    if (clockAnchor === null) return null;
    const estimatedServerMs = clockAnchor.serverTimeMs + Math.max(0, nowMs() - clockAnchor.localAtMs);
    return Math.max(0, Math.ceil((active.expiresAtServerMs - estimatedServerMs) / 1000));
  }

  function snapshot(): PairingSnapshot {
    const active = phase === 'awaiting_scan' || phase === 'approved' ? pending : null;
    return {
      phase,
      browserFamily: deps.browserFamily,
      browserLabel: active !== null ? active.browserLabel : browserLabel,
      signingKeyFingerprintHex: active !== null ? active.fingerprintHex : fingerprintHex,
      qrPayload: active !== null && phase === 'awaiting_scan' ? active.qrJson : null,
      expiresAtServerMs: active !== null ? active.expiresAtServerMs : null,
      remainingSeconds: active !== null ? remainingSecondsOf(active) : null,
      sasCode: active !== null && phase === 'approved' ? active.sasCode : null,
      errorCode,
      syncStatus,
      pairedDeviceId: phase === 'already_paired' ? pairedDeviceId : null,
      pairedBrowserLabel: phase === 'already_paired' ? pairedBrowserLabel : null,
    };
  }

  // The local pairing that makes MESSAGE_PAIRING_START refuse (owner report 2026-12-30: a
  // second pairing could be started while one was already active). A usable active device
  // key is the browser-side meaning of "paired"; recovery_required and revocation-pending
  // states are not, because pairing again is how they are repaired.
  async function readActivePairing(): Promise<{ deviceId: string; browserLabel: string | null } | null> {
    let db: IDBDatabase;
    try {
      db = await deps.openDb();
    } catch {
      return null;
    }
    try {
      if (await isRevocationPending(db)) return null;
      const keys = await loadActiveDeviceKeys(db);
      if (keys.state !== 'usable') return null;
      const storedLabel = await readMeta<unknown>(db, META_KEYS.pairedBrowserLabel);
      const label = typeof storedLabel === 'string' && isSafeBrowserLabel(storedLabel) ? storedLabel : null;
      return { deviceId: keys.record.deviceId, browserLabel: label };
    } catch {
      return null;
    }
  }

  async function state(): Promise<PairingSnapshot> {
    if (phase !== 'idle') return snapshot();
    const epoch = actionEpoch;
    const paired = await readActivePairing();
    if (epoch !== actionEpoch || phase !== 'idle') return snapshot();
    if (paired === null) return snapshot();
    phase = 'already_paired';
    pairedDeviceId = paired.deviceId;
    pairedBrowserLabel = paired.browserLabel;
    errorCode = null;
    return snapshot();
  }

  function finish(nextPhase: PairingPhase, code: string | null): PairingSnapshot {
    if (pending !== null) {
      browserLabel = pending.browserLabel;
      fingerprintHex = pending.fingerprintHex;
    }
    pending = null;
    clockAnchor = null;
    actionEpoch += 1;
    phase = nextPhase;
    errorCode = code;
    syncStatus = null;
    return snapshot();
  }

  function transcriptMatchesPending(transcript: SasTranscript, active: PendingPairing): boolean {
    return transcript.protocol === SAS_PROTOCOL &&
      transcript.sessionId === active.sessionId &&
      transcript.serverNonce === active.serverNonce &&
      transcript.deviceId === active.deviceId &&
      transcript.browserFamily === deps.browserFamily &&
      transcript.browserEcdhPublicKey === active.ecdhPublicKey &&
      transcript.browserSigningPublicKey === active.signingPublicKey;
  }

  function responseMatchesTranscript(response: PairingPollResponse, transcript: SasTranscript): boolean {
    return response.androidPolicyKeyId === transcript.androidPolicyKeyId &&
      response.androidPolicyPublicKey === transcript.androidPolicyPublicKey &&
      response.policyEpoch === transcript.policyEpoch &&
      response.initialPolicyRevision === transcript.initialPolicyRevision &&
      response.initialPolicyDigest === transcript.initialPolicyDigest;
  }

  async function verifyProof(
    proof: PairingPollResponse['serverTimeProof'],
    deviceId: string,
    requestId: string,
    serverTimeMs: number,
  ): Promise<boolean> {
    try {
      return await verifyServerTimeProof(proof, deps.controlKey, { deviceId, requestId, serverTimeMs });
    } catch {
      return false;
    }
  }

  async function start(labelRaw: string, options?: { rePair?: boolean }): Promise<PairingSnapshot> {
    const epoch = ++actionEpoch;
    pending = null;
    clockAnchor = null;
    syncStatus = null;
    errorCode = null;
    const label = typeof labelRaw === 'string' ? labelRaw.trim() : '';
    if (!isSafeBrowserLabel(label)) {
      phase = 'idle';
      browserLabel = null;
      fingerprintHex = null;
      errorCode = 'browser_label_invalid';
      return snapshot();
    }
    if (options?.rePair !== true) {
      const active = await readActivePairing();
      if (epoch !== actionEpoch) return snapshot();
      if (active !== null) {
        phase = 'already_paired';
        browserLabel = null;
        fingerprintHex = null;
        pairedDeviceId = active.deviceId;
        pairedBrowserLabel = active.browserLabel;
        errorCode = 'already_paired';
        return snapshot();
      }
    }
    phase = 'idle';
    browserLabel = label;
    fingerprintHex = null;
    pairedDeviceId = null;
    pairedBrowserLabel = null;

    let material;
    let fingerprint: string;
    try {
      material = await generateBrowserKeyMaterial();
      fingerprint = await signingKeyFingerprintHex(material.signingPublicKey);
    } catch {
      if (epoch !== actionEpoch) return snapshot();
      errorCode = 'key_generation_failed';
      return snapshot();
    }
    if (epoch !== actionEpoch) return snapshot();
    fingerprintHex = fingerprint;

    let created;
    try {
      created = await createPairingSession({
        apiBaseUrl: deps.apiBaseUrl,
        body: {
          protocolVersion: SAS_PROTOCOL,
          browserFamily: deps.browserFamily,
          browserVersion: sanitizeBrowserVersion(deps.browserVersion),
          browserLabel: label,
          browserEcdhPublicKey: material.ecdhPublicKey,
          browserSigningPublicKey: material.signingPublicKey,
        },
        ...fetchOption,
      });
    } catch (error) {
      if (epoch !== actionEpoch) return snapshot();
      errorCode = errorCodeOf(error);
      return snapshot();
    }
    if (epoch !== actionEpoch) return snapshot();

    const response = created.response;
    const proofOk = await verifyProof(
      response.serverTimeProof,
      response.deviceId,
      created.requestId,
      response.serverTimeMs,
    );
    if (epoch !== actionEpoch) return snapshot();
    if (!proofOk) {
      errorCode = 'time_proof_invalid';
      return snapshot();
    }

    const qrJson = pairingQrJson({
      protocolVersion: SAS_PROTOCOL,
      sessionId: response.sessionId,
      pairingCapability: response.pairingCapability,
      serverNonce: response.serverNonce,
      deviceId: response.deviceId,
      browserFamily: deps.browserFamily,
      browserLabel: label,
      browserEcdhPublicKey: material.ecdhPublicKey,
      browserSigningPublicKey: material.signingPublicKey,
      expiresAtServerMs: response.expiresAtServerMs,
    });
    pending = {
      sessionId: response.sessionId,
      pairingCapability: response.pairingCapability,
      serverNonce: response.serverNonce,
      deviceId: response.deviceId,
      browserLabel: label,
      expiresAtServerMs: response.expiresAtServerMs,
      ecdhPrivateKey: material.ecdhPrivateKey,
      signingPrivateKey: material.signingPrivateKey,
      ecdhPublicKey: material.ecdhPublicKey,
      signingPublicKey: material.signingPublicKey,
      fingerprintHex: fingerprint,
      qrJson,
      phase: 'awaiting_scan',
      transcript: null,
      transcriptJcs: null,
      sasCode: null,
      envelope: null,
      envelopeJcs: null,
      completion: null,
    };
    phase = 'awaiting_scan';
    errorCode = null;
    clockAnchor = { serverTimeMs: response.serverTimeMs, localAtMs: nowMs() };
    return snapshot();
  }

  async function poll(): Promise<PairingSnapshot> {
    const active = pending;
    if (active === null) return snapshot();

    let result;
    try {
      result = await pollPairingSession({
        apiBaseUrl: deps.apiBaseUrl,
        sessionId: active.sessionId,
        pairingCapability: active.pairingCapability,
        deviceId: active.deviceId,
        ...fetchOption,
      });
    } catch (error) {
      if (pending !== active) return snapshot();
      const code = errorCodeOf(error);
      if (code === 'PAIRING_EXPIRED') return finish('expired', 'PAIRING_EXPIRED');
      if (error instanceof BrowserApiError && !error.retryable) return finish('failed', code);
      errorCode = code;
      return snapshot();
    }
    if (pending !== active) return snapshot();

    const response = result.response;
    const proofOk = await verifyProof(
      response.serverTimeProof,
      active.deviceId,
      result.requestId,
      response.serverTimeMs,
    );
    if (pending !== active) return snapshot();
    if (!proofOk) {
      errorCode = 'time_proof_invalid';
      return snapshot();
    }
    clockAnchor = { serverTimeMs: response.serverTimeMs, localAtMs: nowMs() };
    if (response.expiresAtServerMs !== active.expiresAtServerMs) {
      return finish('failed', 'session_mismatch');
    }

    if (response.state === 'waiting_for_android') {
      errorCode = null;
      active.phase = 'awaiting_scan';
      phase = 'awaiting_scan';
      return snapshot();
    }
    if (response.state === 'expired') return finish('expired', 'PAIRING_EXPIRED');
    if (response.state === 'cancelled') return finish('cancelled', null);
    // A completed session we never tried to complete was consumed by another key; one we
    // did try may be our own completed request whose response was lost — let confirm replay.
    if (response.state === 'completed' && active.completion === null) {
      return finish('failed', 'PAIRING_CONSUMED');
    }

    const transcript = response.sasTranscript;
    const envelope = response.initialPolicyEnvelope;
    if (
      transcript === null ||
      envelope === null ||
      response.androidPolicyKeyId === null ||
      response.androidPolicyPublicKey === null ||
      response.policyEpoch === null ||
      response.initialPolicyRevision === null ||
      response.initialPolicyDigest === null
    ) {
      return finish('failed', 'INVALID_RESPONSE');
    }
    if (!transcriptMatchesPending(transcript, active) || !responseMatchesTranscript(response, transcript)) {
      return finish('failed', 'sas_mismatch');
    }
    const transcriptJcs = canonicalize(sasTranscriptToJson(transcript));
    const envelopeJcs = canonicalize(envelope);
    if (active.transcriptJcs !== null) {
      if (active.transcriptJcs !== transcriptJcs || active.envelopeJcs !== envelopeJcs) {
        return finish('failed', 'sas_mismatch');
      }
      errorCode = null;
      phase = 'approved';
      return snapshot();
    }
    let sas;
    try {
      sas = await computeSasResult(transcript);
    } catch {
      if (pending !== active) return snapshot();
      return finish('failed', 'sas_mismatch');
    }
    if (pending !== active) return snapshot();
    active.transcript = transcript;
    active.transcriptJcs = sas.jcs;
    active.sasCode = sas.code;
    active.envelope = envelope;
    active.envelopeJcs = envelopeJcs;
    active.phase = 'approved';
    phase = 'approved';
    errorCode = null;
    return snapshot();
  }

  async function pinRecords(
    db: IDBDatabase,
    enrollment: PolicyEnrollmentRecord,
    deviceKeyRecord: DeviceKeyRecord,
    verifiedRecord: VerifiedPolicyRecord,
    existingKeys: DeviceKeyRecord[],
    browserLabel: string,
  ): Promise<void> {
    let stored = null;
    try {
      stored = await readStoredStatus(db);
    } catch {
      stored = null;
    }
    const tx = db.transaction(
      [POLICY_STORE, DEVICE_KEYS_STORE, 'meta', CLEANUP_PENDING_STORE, OUTBOX_STORE],
      'readwrite',
    );
    const policyStore = tx.objectStore(POLICY_STORE);
    const deviceStore = tx.objectStore(DEVICE_KEYS_STORE);
    // A new pairing supersedes any prior device's revocation tombstone, pending unpair
    // request, uninstall capability and telemetry outbox.
    tx.objectStore(CLEANUP_PENDING_STORE).clear();
    clearTelemetryInTransaction(tx);
    policyStore.put(enrollment);
    policyStore.delete(POLICY_PREVIOUS_ID);
    policyStore.delete(POLICY_CURRENT_ID);
    putVerifiedPolicyInTransaction(tx, verifiedRecord);
    const metaStore = tx.objectStore('meta');
    metaStore.put({ key: META_KEYS.policyIntegrity, value: null });
    metaStore.put({ key: META_KEYS.pairedBrowserLabel, value: browserLabel });
    metaStore.delete(META_KEYS.unpairRequest);
    metaStore.delete(META_KEYS.uninstallSignal);
    if (stored !== null) metaStore.put({ key: META_KEYS.status, value: { ...stored, deviceAuthorization: 'paired' } });
    for (const record of existingKeys) {
      if (record.deviceId !== deviceKeyRecord.deviceId && record.state === 'active') {
        deviceStore.put({ ...record, state: 'recovery_required' });
      }
    }
    deviceStore.put(deviceKeyRecord);
    await transactionDone(tx);
  }

  async function confirm(): Promise<PairingSnapshot> {
    const active = pending;
    if (
      active === null ||
      active.phase !== 'approved' ||
      active.transcript === null ||
      active.transcriptJcs === null ||
      active.envelope === null
    ) {
      return snapshot();
    }
    if (active.completion === null) {
      let completion: CompletionAttempt;
      try {
        const requestId = createRequestId();
        const transcriptDigestHex = await sha256HexOf(utf8Encode(active.transcriptJcs));
        const deviceProof = await signDeviceMessage(
          active.signingPrivateKey,
          pairCompleteSigningMessage(
            active.sessionId,
            active.deviceId,
            transcriptDigestHex,
            requestId,
            active.serverNonce,
          ),
        );
        completion = { requestId, body: { requestId, sasConfirmed: true, deviceProof } };
      } catch {
        if (pending !== active) return snapshot();
        errorCode = 'completion_signing_failed';
        return snapshot();
      }
      if (pending !== active) return snapshot();
      active.completion = completion;
    }
    const completion = active.completion;

    let response;
    try {
      response = await completePairingSession({
        apiBaseUrl: deps.apiBaseUrl,
        sessionId: active.sessionId,
        pairingCapability: active.pairingCapability,
        deviceId: active.deviceId,
        requestId: completion.requestId,
        body: completion.body,
        ...fetchOption,
      });
    } catch (error) {
      if (pending !== active) return snapshot();
      const code = errorCodeOf(error);
      if (code === 'PAIRING_EXPIRED') return finish('expired', 'PAIRING_EXPIRED');
      if (error instanceof BrowserApiError && !error.retryable) return finish('failed', code);
      errorCode = code;
      return snapshot();
    }
    if (pending !== active) return snapshot();

    const proofOk = await verifyProof(
      response.serverTimeProof,
      active.deviceId,
      completion.requestId,
      response.serverTimeMs,
    );
    if (pending !== active) return snapshot();
    if (!proofOk) {
      errorCode = 'time_proof_invalid';
      return snapshot();
    }
    clockAnchor = { serverTimeMs: response.serverTimeMs, localAtMs: nowMs() };

    const transcript = active.transcript;
    if (
      response.policyEpoch !== transcript.policyEpoch ||
      response.androidPolicyKeyId !== transcript.androidPolicyKeyId
    ) {
      return finish('failed', 'completion_mismatch');
    }

    const pinnedAtMs = nowMs();
    const enrollment: PolicyEnrollmentRecord = {
      id: POLICY_ENROLLMENT_ID,
      accountUid: transcript.accountUid,
      deviceId: active.deviceId,
      policyEpoch: transcript.policyEpoch,
      androidPolicyKeyId: transcript.androidPolicyKeyId,
      androidPolicyPublicKey: transcript.androidPolicyPublicKey,
      initialRevision: transcript.initialPolicyRevision,
      initialPolicyDigestHex: transcript.initialPolicyDigest,
      pinnedAtMs,
    };
    const enrollmentBinding: PolicyEnrollment = {
      accountUid: enrollment.accountUid,
      deviceId: enrollment.deviceId,
      policyEpoch: enrollment.policyEpoch,
      androidPolicyKeyId: enrollment.androidPolicyKeyId,
      androidPolicyPublicKey: enrollment.androidPolicyPublicKey,
    };

    let verified: PolicyVerifyResult;
    try {
      verified = await verifyPolicyEnvelope({
        envelope: active.envelope,
        enrollment: enrollmentBinding,
        browserEcdhPrivateKey: active.ecdhPrivateKey,
        anchor: {
          kind: 'initial_pairing',
          revision: enrollment.initialRevision,
          policyDigestHex: enrollment.initialPolicyDigestHex,
        },
      });
    } catch {
      verified = { ok: false, code: 'envelope_malformed' };
    }
    if (pending !== active) return snapshot();
    if (!verified.ok) return finish('failed', verified.code);

    const deviceKeyRecord: DeviceKeyRecord = {
      id: active.deviceId,
      deviceId: active.deviceId,
      androidPolicyKeyId: transcript.androidPolicyKeyId,
      policyEpoch: transcript.policyEpoch,
      ecdhPublicKey: active.ecdhPublicKey,
      signingPublicKey: active.signingPublicKey,
      ecdhPrivateKey: active.ecdhPrivateKey,
      signingPrivateKey: active.signingPrivateKey,
      createdAtMs: pinnedAtMs,
      state: 'active',
    };
    const verifiedRecord: VerifiedPolicyRecord = {
      id: POLICY_CURRENT_ID,
      policy: verified.policy,
      policyEpoch: verified.header.policyEpoch,
      revision: verified.revision,
      policyDigestHex: verified.policyDigestHex,
      header: verified.header,
      verifiedAtMs: pinnedAtMs,
    };

    let db: IDBDatabase;
    let existingKeys: DeviceKeyRecord[];
    try {
      db = await deps.openDb();
      existingKeys = await listDeviceKeyRecords(db);
    } catch {
      if (pending !== active) return snapshot();
      errorCode = 'storage_unavailable';
      return snapshot();
    }
    if (pending !== active) return snapshot();
    try {
      await pinRecords(db, enrollment, deviceKeyRecord, verifiedRecord, existingKeys, active.browserLabel);
    } catch {
      if (pending !== active) return snapshot();
      errorCode = 'storage_unavailable';
      return snapshot();
    }
    if (pending !== active) return snapshot();

    pending = null;
    clockAnchor = null;
    phase = 'completed';
    errorCode = null;
    syncStatus = null;
    const epoch = ++actionEpoch;
    if (deps.onPaired !== undefined) {
      let result: SyncStatus | null = null;
      try {
        result = await deps.onPaired();
      } catch {
        result = null;
      }
      if (epoch === actionEpoch) syncStatus = result;
    }
    return snapshot();
  }

  async function cancel(): Promise<PairingSnapshot> {
    ++actionEpoch;
    if (pending === null) return snapshot();
    return finish('cancelled', null);
  }

  return { snapshot, state, start, poll, confirm, cancel };
}
