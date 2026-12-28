// Dataset download layer (plan §4.12, §9): closed failure codes over the public
// current-manifest and pack endpoints. Transient failures stay retryable; signature and
// version decisions belong to verify.ts, not here.
import { BrowserApiError } from '../api/errors.ts';
import {
  fetchDatasetCurrentManifest,
  fetchDatasetPack,
  type FetchLike,
  type FetchStreamLike,
} from '../api/client.ts';
import type { Bytes } from '../crypto/encoding.ts';

export type DatasetDownloadFailureCode =
  | 'dataset_timeout'
  | 'dataset_network_failure'
  | 'dataset_invalid_response'
  | 'dataset_http_error'
  | 'dataset_pack_too_large';

export interface DatasetDownloadFailure {
  ok: false;
  code: DatasetDownloadFailureCode;
  httpStatus: number | null;
  retryable: boolean;
  retryAfterSeconds: number | null;
  apiCode: string | null;
}

export type DatasetManifestDownloadResult =
  | { ok: true; status: 'ok'; manifestText: string }
  | { ok: true; status: 'not_modified' }
  | DatasetDownloadFailure;

export type DatasetPackDownloadResult = { ok: true; bytes: Bytes } | DatasetDownloadFailure;

function mapDownloadError(error: unknown): DatasetDownloadFailure {
  const failure = (
    code: DatasetDownloadFailureCode,
    fields: Partial<Omit<DatasetDownloadFailure, 'ok' | 'code'>>,
  ): DatasetDownloadFailure => ({
    ok: false,
    code,
    httpStatus: fields.httpStatus ?? null,
    retryable: fields.retryable ?? false,
    retryAfterSeconds: fields.retryAfterSeconds ?? null,
    apiCode: fields.apiCode ?? null,
  });
  if (!(error instanceof BrowserApiError)) {
    return failure('dataset_network_failure', { retryable: true });
  }
  if (error.code === 'TIMEOUT') return failure('dataset_timeout', { retryable: true });
  if (error.code === 'NETWORK_FAILURE') return failure('dataset_network_failure', { retryable: true });
  if (error.code === 'INVALID_RESPONSE' || error.code === 'INVALID_REQUEST') {
    return failure('dataset_invalid_response', { httpStatus: error.status });
  }
  return failure('dataset_http_error', {
    httpStatus: error.status,
    retryable: error.retryable,
    retryAfterSeconds: error.retryAfterSeconds,
    apiCode: error.code,
  });
}

export interface DownloadCurrentManifestInput {
  datasetBaseUrl: string;
  etag?: string | null;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export async function downloadCurrentManifest(
  input: DownloadCurrentManifestInput,
): Promise<DatasetManifestDownloadResult> {
  try {
    const result = await fetchDatasetCurrentManifest(input);
    if (result.status === 'not_modified') return { ok: true, status: 'not_modified' };
    return { ok: true, status: 'ok', manifestText: result.manifestText };
  } catch (error) {
    return mapDownloadError(error);
  }
}

export interface DownloadDatasetPackInput {
  datasetBaseUrl: string;
  packPath: string;
  maxBytes: number;
  fetchImpl?: FetchStreamLike;
  timeoutMs?: number;
}

export async function downloadDatasetPack(input: DownloadDatasetPackInput): Promise<DatasetPackDownloadResult> {
  try {
    const result = await fetchDatasetPack(input);
    if (result.status === 'too_large') {
      return { ok: false, code: 'dataset_pack_too_large', httpStatus: null, retryable: false, retryAfterSeconds: null, apiCode: null };
    }
    return { ok: true, bytes: result.bytes };
  } catch (error) {
    return mapDownloadError(error);
  }
}
