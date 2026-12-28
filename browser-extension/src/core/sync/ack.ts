// Activation acknowledgement body construction (plan §6.3, §8.9): the ack body is frozen
// before the activation journal commits and its digest is persisted in the journal; a
// pending ack rebuilds the identical body and reuses the identical request ID.
import type { AckRequestBody } from '../api/client.ts';
import { createRequestId } from '../api/requestTicket.ts';
import { utf8Encode } from '../crypto/encoding.ts';
import { canonicalize } from '../crypto/jcs.ts';
import type { JsonValue } from '../crypto/json.ts';
import { sha256HexOf } from '../crypto/requestSigner.ts';
import { SHA256_HEX_RE, UUID_RE } from '../crypto/schema.ts';
import type { PreparedActivationAcknowledgement } from '../dataset/updater.ts';
import type { ActivationJournalRecord } from '../filtering/activationJournal.ts';
import type { CompileDnrReport } from '../filtering/ruleCompiler.ts';

export function ackBodyFor(
  target: { policyEpoch: string; revision: string; datasetVersion: string; digestHex: string; ruleCount: number },
  activationId: string,
): AckRequestBody {
  return {
    policyEpoch: target.policyEpoch,
    policyRevision: target.revision,
    datasetVersion: target.datasetVersion,
    activeRuleDigest: target.digestHex,
    activeRuleCount: target.ruleCount,
    activationId,
  };
}

export async function ackBodyDigestHex(body: AckRequestBody): Promise<string> {
  return sha256HexOf(utf8Encode(canonicalize(body as unknown as JsonValue)));
}

export async function prepareAcknowledgement(
  report: CompileDnrReport,
  datasetVersion: string,
): Promise<PreparedActivationAcknowledgement> {
  const activationId = crypto.randomUUID();
  const body = ackBodyFor(
    {
      policyEpoch: report.policyEpoch,
      revision: report.revision,
      datasetVersion,
      digestHex: report.digestHex,
      ruleCount: report.ruleCount,
    },
    activationId,
  );
  return {
    activationId,
    acknowledgement: { requestId: createRequestId(), bodyDigestHex: await ackBodyDigestHex(body) },
  };
}

// Rebuilds the ack body for a journal record and checks it against the frozen digest.
// Returns null when the record cannot be acknowledged safely (never sends a body that
// differs from what was committed).
export async function ackBodyFromJournal(record: ActivationJournalRecord): Promise<AckRequestBody | null> {
  const ack = record.acknowledgement;
  const target = record.target;
  if (ack.requestId === null || ack.bodyDigestHex === null) return null;
  if (!UUID_RE.test(ack.requestId) || !UUID_RE.test(record.activationId)) return null;
  if (!SHA256_HEX_RE.test(ack.bodyDigestHex)) return null;
  if (target.policyEpoch === null || target.revision === null || target.datasetVersion === null) return null;
  const body = ackBodyFor(
    {
      policyEpoch: target.policyEpoch,
      revision: target.revision,
      datasetVersion: target.datasetVersion,
      digestHex: target.digestHex,
      ruleCount: target.ruleCount,
    },
    record.activationId,
  );
  return (await ackBodyDigestHex(body)) === ack.bodyDigestHex ? body : null;
}
