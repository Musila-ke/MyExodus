// Bounded streaming gzip NDJSON pack import (plan §4.12): decompresses in a stream, parses
// one line at a time, never allocates the full uncompressed pack, validates canonical
// publisher order and supports resuming from a committed staging cursor.
import type { Bytes } from '../crypto/encoding.ts';
import { utf8Decode } from '../crypto/encoding.ts';
import { parseStrictJson, StrictJsonError, type JsonValue } from '../crypto/json.ts';
import { CATEGORY_ORDER, type CategoryId } from '../filtering/priorities.ts';
import { DATASET_HARD_LIMITS, type DatasetCategoryCounts } from './manifest.ts';

export const DATASET_IMPORT_BATCH_SIZE = 5000;

const PACK_SOURCE_CHUNK_BYTES = 256 * 1024;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_LABEL_RE = /^[0-9]+$/;

export interface DatasetRecord {
  categoryId: CategoryId;
  domain: string;
}

export type StreamImportErrorCode =
  | 'pack_decompress_failed'
  | 'line_too_long'
  | 'record_invalid'
  | 'record_order_invalid'
  | 'duplicate_record'
  | 'record_limit_exceeded'
  | 'uncompressed_limit_exceeded'
  | 'category_count_mismatch'
  | 'uncompressed_size_mismatch'
  | 'empty_pack'
  | 'staging_cursor_mismatch'
  | 'staging_write_failed';

export interface StreamImportInput {
  packBytes: Bytes;
  categoryCounts: DatasetCategoryCounts;
  uncompressedBytes: number;
  startRecordIndex?: number;
  startCounts?: DatasetCategoryCounts;
  batchSize?: number;
  limits?: Partial<typeof DATASET_HARD_LIMITS>;
  onBatch: (records: DatasetRecord[]) => Promise<void>;
}

export interface StreamImportSuccess {
  ok: true;
  recordCount: number;
  categoryCounts: DatasetCategoryCounts;
  uncompressedBytes: number;
}

export type StreamImportResult = StreamImportSuccess | { ok: false; code: StreamImportErrorCode };

export function isValidDatasetDomain(domain: unknown, maxBytes: number = DATASET_HARD_LIMITS.hostnameBytes): domain is string {
  if (typeof domain !== 'string' || domain.length === 0 || domain.length > maxBytes) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  let allNumeric = true;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return false;
    if (!NUMERIC_LABEL_RE.test(label)) allNumeric = false;
  }
  return !allNumeric;
}

function packChunkStream(packBytes: Bytes): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= packBytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + PACK_SOURCE_CHUNK_BYTES, packBytes.length);
      controller.enqueue(packBytes.subarray(offset, end));
      offset = end;
    },
  });
}

export async function streamImportDatasetPack(input: StreamImportInput): Promise<StreamImportResult> {
  const limits = { ...DATASET_HARD_LIMITS, ...(input.limits ?? {}) };
  const batchSize = input.batchSize ?? DATASET_IMPORT_BATCH_SIZE;
  const startRecordIndex = input.startRecordIndex ?? 0;
  const startCounts = input.startCounts ?? { adult: 0, gambling: 0, social: 0 };
  const fail = (code: StreamImportErrorCode): StreamImportResult => ({ ok: false, code });

  if (!Number.isSafeInteger(startRecordIndex) || startRecordIndex < 0) return fail('staging_cursor_mismatch');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) return fail('record_invalid');
  if (startCounts.adult + startCounts.gambling + startCounts.social !== startRecordIndex) {
    return fail('staging_cursor_mismatch');
  }

  const counts: DatasetCategoryCounts = { adult: 0, gambling: 0, social: 0 };
  let processed = 0;
  let uncompressedTotal = 0;
  let lastCategoryIndex = -1;
  let lastDomain = '';
  let batch: DatasetRecord[] = [];
  let cursorChecked = startRecordIndex === 0;

  const flush = async (): Promise<StreamImportErrorCode | null> => {
    if (batch.length === 0) return null;
    const pending = batch;
    batch = [];
    try {
      await input.onBatch(pending);
    } catch {
      return 'staging_write_failed';
    }
    return null;
  };

  // Returns null on success, a closed failure code otherwise.
  const processLine = (lineBytes: Uint8Array): StreamImportErrorCode | null => {
    if (lineBytes.length === 0) return 'record_invalid';
    // Publisher maxLineBytes counts the trailing newline: content + '\n' <= lineBytes.
    if (lineBytes.length + 1 > limits.lineBytes) return 'line_too_long';
    let text: string;
    try {
      text = utf8Decode(lineBytes as Bytes);
    } catch {
      return 'record_invalid';
    }
    let value: JsonValue;
    try {
      value = parseStrictJson(text);
    } catch (error) {
      if (error instanceof StrictJsonError) return 'record_invalid';
      throw error;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'record_invalid';
    const fields = value as { [key: string]: JsonValue };
    const keys = Object.keys(fields);
    if (
      keys.length !== 2 ||
      !Object.prototype.hasOwnProperty.call(fields, 'categoryId') ||
      !Object.prototype.hasOwnProperty.call(fields, 'domain')
    ) {
      return 'record_invalid';
    }
    const categoryRaw = fields.categoryId;
    const domainRaw = fields.domain;
    if (typeof categoryRaw !== 'string' || typeof domainRaw !== 'string') return 'record_invalid';
    const categoryIndex = (CATEGORY_ORDER as readonly string[]).indexOf(categoryRaw);
    if (categoryIndex === -1) return 'record_invalid';
    if (!isValidDatasetDomain(domainRaw, limits.hostnameBytes)) return 'record_invalid';
    const categoryId = categoryRaw as CategoryId;

    if (categoryIndex < lastCategoryIndex) return 'record_order_invalid';
    if (categoryIndex === lastCategoryIndex) {
      if (domainRaw === lastDomain) return 'duplicate_record';
      if (domainRaw < lastDomain) return 'record_order_invalid';
    }
    lastCategoryIndex = categoryIndex;
    lastDomain = domainRaw;

    processed += 1;
    if (processed > limits.records) return 'record_limit_exceeded';
    counts[categoryId] += 1;
    if (counts[categoryId] > input.categoryCounts[categoryId]) return 'category_count_mismatch';

    if (processed <= startRecordIndex) {
      if (processed === startRecordIndex) {
        for (const category of CATEGORY_ORDER) {
          if (counts[category] !== startCounts[category]) return 'staging_cursor_mismatch';
        }
        cursorChecked = true;
      }
      return null;
    }
    batch.push({ categoryId, domain: domainRaw });
    return null;
  };

  const reader = packChunkStream(input.packBytes)
    .pipeThrough(new DecompressionStream('gzip') as TransformStream<Uint8Array, Uint8Array>)
    .getReader();
  let leftover: Uint8Array | null = null;
  let code: StreamImportErrorCode | null = null;

  const handleLine = (lineBytes: Uint8Array): StreamImportErrorCode | null => {
    const previousProcessed = processed;
    const result = processLine(lineBytes);
    if (result !== null && previousProcessed < startRecordIndex) return 'staging_cursor_mismatch';
    return result;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      uncompressedTotal += value.length;
      if (uncompressedTotal > limits.uncompressedBytes) {
        code = 'uncompressed_limit_exceeded';
        break;
      }
      if (uncompressedTotal > input.uncompressedBytes) {
        code = 'uncompressed_size_mismatch';
        break;
      }
      let start = 0;
      for (;;) {
        const newline = value.indexOf(0x0a, start);
        if (newline === -1) break;
        const segment = value.subarray(start, newline);
        let lineBytes: Uint8Array;
        if (leftover === null) {
          lineBytes = segment;
        } else {
          lineBytes = new Uint8Array(leftover.length + segment.length);
          lineBytes.set(leftover, 0);
          lineBytes.set(segment, leftover.length);
          leftover = null;
        }
        code = handleLine(lineBytes);
        if (code !== null) break;
        if (batch.length >= batchSize) {
          code = await flush();
          if (code !== null) break;
        }
        start = newline + 1;
      }
      if (code !== null) break;
      if (start < value.length) {
        const tail = value.subarray(start);
        let nextLeftover: Uint8Array;
        if (leftover === null) {
          nextLeftover = tail;
        } else {
          nextLeftover = new Uint8Array(leftover.length + tail.length);
          nextLeftover.set(leftover, 0);
          nextLeftover.set(tail, leftover.length);
        }
        leftover = nextLeftover;
        if (leftover.length + 1 > limits.lineBytes) {
          code = 'line_too_long';
          break;
        }
      }
    }
  } catch {
    code = 'pack_decompress_failed';
  }

  if (code === null && leftover !== null && leftover.length > 0) {
    code = handleLine(leftover);
    if (code === null && batch.length >= batchSize) code = await flush();
  }

  if (code === null && !cursorChecked) code = 'staging_cursor_mismatch';
  if (code === null && processed === 0) code = 'empty_pack';
  if (code === null) {
    for (const category of CATEGORY_ORDER) {
      if (counts[category] !== input.categoryCounts[category]) {
        code = 'category_count_mismatch';
        break;
      }
    }
  }
  if (code === null && uncompressedTotal !== input.uncompressedBytes) code = 'uncompressed_size_mismatch';
  if (code === null) code = await flush();

  if (code !== null) {
    try {
      await reader.cancel();
    } catch {
      // Stream already errored or closed.
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
    return { ok: false, code };
  }
  try {
    reader.releaseLock();
  } catch {
    // Lock already released.
  }
  return {
    ok: true,
    recordCount: processed,
    categoryCounts: counts,
    uncompressedBytes: uncompressedTotal,
  };
}
