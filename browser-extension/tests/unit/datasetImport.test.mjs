// Step 10 unit coverage (plan §4.12): bounded streaming gzip NDJSON pack import —
// ordering, dedupe, limits, cursor resume and every closed failure code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import {
  DATASET_IMPORT_BATCH_SIZE,
  isValidDatasetDomain,
  streamImportDatasetPack,
} from '../../src/core/dataset/streamImport.ts';

const RECORDS = [
  { categoryId: 'adult', domain: 'alpha.example.com' },
  { categoryId: 'adult', domain: 'beta.example.com' },
  { categoryId: 'gambling', domain: 'bet.example.com' },
  { categoryId: 'social', domain: 'chat.example.com' },
  { categoryId: 'social', domain: 'social.example.com' },
];

function ndjsonOf(records, trailingNewline = true) {
  const text = records.map((r) => JSON.stringify({ categoryId: r.categoryId, domain: r.domain })).join('\n');
  return trailingNewline ? `${text}\n` : text;
}

function packOfText(text) {
  const uncompressed = Buffer.from(text, 'utf8');
  return {
    bytes: new Uint8Array(gzipSync(uncompressed, { level: 9 })),
    uncompressedBytes: uncompressed.length,
  };
}

function countsOf(records) {
  const counts = { adult: 0, gambling: 0, social: 0 };
  for (const record of records) counts[record.categoryId] += 1;
  return counts;
}

function validPack(records = RECORDS) {
  return packOfText(ndjsonOf(records));
}

async function run(packBytes, overrides = {}) {
  const batches = [];
  const result = await streamImportDatasetPack({
    packBytes,
    categoryCounts: countsOf(RECORDS),
    uncompressedBytes: packOfText(ndjsonOf(RECORDS)).uncompressedBytes,
    onBatch: async (records) => {
      batches.push(records);
    },
    ...overrides,
  });
  return { result, batches };
}

test('streamImportDatasetPack imports a canonical pack in bounded batches', async () => {
  assert.equal(DATASET_IMPORT_BATCH_SIZE, 5000);
  const pack = validPack();
  const { result, batches } = await run(pack.bytes, { batchSize: 2 });
  assert.deepEqual(result, {
    ok: true,
    recordCount: 5,
    categoryCounts: { adult: 2, gambling: 1, social: 2 },
    uncompressedBytes: pack.uncompressedBytes,
  });
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [2, 2, 1],
  );
  assert.deepEqual(batches[0], [
    { categoryId: 'adult', domain: 'alpha.example.com' },
    { categoryId: 'adult', domain: 'beta.example.com' },
  ]);
});

test('streamImportDatasetPack resumes from a committed cursor and skips prefix records', async () => {
  const pack = validPack();
  const batches = [];
  const result = await streamImportDatasetPack({
    packBytes: pack.bytes,
    categoryCounts: countsOf(RECORDS),
    uncompressedBytes: pack.uncompressedBytes,
    startRecordIndex: 2,
    startCounts: { adult: 2, gambling: 0, social: 0 },
    batchSize: 2,
    onBatch: async (records) => {
      batches.push(records);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.recordCount, 5);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0], [
    { categoryId: 'gambling', domain: 'bet.example.com' },
    { categoryId: 'social', domain: 'chat.example.com' },
  ]);

  const wrongCounts = await streamImportDatasetPack({
    packBytes: pack.bytes,
    categoryCounts: countsOf(RECORDS),
    uncompressedBytes: pack.uncompressedBytes,
    startRecordIndex: 2,
    startCounts: { adult: 1, gambling: 1, social: 0 },
    onBatch: async () => undefined,
  });
  assert.deepEqual(wrongCounts, { ok: false, code: 'staging_cursor_mismatch' });

  const badPrefix = packOfText('not-json\n' + ndjsonOf(RECORDS));
  const badPrefixResult = await streamImportDatasetPack({
    packBytes: badPrefix.bytes,
    categoryCounts: countsOf(RECORDS),
    uncompressedBytes: badPrefix.uncompressedBytes,
    startRecordIndex: 1,
    startCounts: { adult: 1, gambling: 0, social: 0 },
    onBatch: async () => undefined,
  });
  assert.deepEqual(badPrefixResult, { ok: false, code: 'staging_cursor_mismatch' });

  assert.deepEqual(
    await run(pack.bytes, { startRecordIndex: -1 }),
    { result: { ok: false, code: 'staging_cursor_mismatch' }, batches: [] },
  );
  assert.equal((await run(pack.bytes, { startRecordIndex: 1, startCounts: { adult: 0, gambling: 0, social: 0 } })).result.code, 'staging_cursor_mismatch');
  assert.equal((await run(pack.bytes, { batchSize: 0 })).result.code, 'record_invalid');
});

test('streamImportDatasetPack rejects malformed, unordered and duplicate records', async () => {
  async function codeForText(text) {
    const pack = packOfText(text);
    const { result } = await run(pack.bytes, { uncompressedBytes: pack.uncompressedBytes });
    return result.ok ? 'ok' : result.code;
  }

  assert.equal(await codeForText(ndjsonOf([
    { categoryId: 'adult', domain: 'beta.example.com' },
    { categoryId: 'adult', domain: 'alpha.example.com' },
    { categoryId: 'gambling', domain: 'bet.example.com' },
    { categoryId: 'social', domain: 'chat.example.com' },
  ])), 'record_order_invalid');
  assert.equal(await codeForText(ndjsonOf([
    { categoryId: 'adult', domain: 'alpha.example.com' },
    { categoryId: 'gambling', domain: 'bet.example.com' },
    { categoryId: 'adult', domain: 'beta.example.com' },
    { categoryId: 'social', domain: 'chat.example.com' },
  ])), 'record_order_invalid');
  assert.equal(await codeForText(ndjsonOf([
    { categoryId: 'adult', domain: 'alpha.example.com' },
    { categoryId: 'adult', domain: 'alpha.example.com' },
  ])), 'duplicate_record');
  assert.equal(await codeForText(ndjsonOf([
    { categoryId: 'adult', domain: 'alpha.example.com' },
    { categoryId: 'video', domain: 'vid.example.com' },
  ])), 'record_invalid');
  assert.equal(await codeForText('not json\n'), 'record_invalid');
  assert.equal(await codeForText('[1,2]\n'), 'record_invalid');
  assert.equal(await codeForText('{"categoryId":"adult"}\n'), 'record_invalid');
  assert.equal(await codeForText('{"categoryId":"adult","domain":"a.example.com","extra":1}\n'), 'record_invalid');
  assert.equal(await codeForText(ndjsonOf([
    { categoryId: 'adult', domain: 'Upper.example.com' },
  ])), 'record_invalid');
  assert.equal(await codeForText(ndjsonOf([
    { categoryId: 'adult', domain: 'localhost' },
  ])), 'record_invalid');
  assert.equal(await codeForText(ndjsonOf([
    { categoryId: 'adult', domain: '1.2' },
  ])), 'record_invalid');
  assert.equal(await codeForText('\n'), 'record_invalid');

  const invalidUtf8 = Buffer.concat([
    Buffer.from('{"categoryId":"adult","domain":"'),
    Buffer.from([0xff]),
    Buffer.from('x.example.com"}\n'),
  ]);
  const invalidUtf8Pack = packOfText('');
  invalidUtf8Pack.bytes = new Uint8Array(gzipSync(invalidUtf8));
  invalidUtf8Pack.uncompressedBytes = invalidUtf8.length;
  assert.equal((await run(invalidUtf8Pack.bytes, { uncompressedBytes: invalidUtf8Pack.uncompressedBytes })).result.code, 'record_invalid');
});

test('streamImportDatasetPack enforces line, record, uncompressed and count limits', async () => {
  const pack = validPack();

  const tooLongLine = packOfText(`${'a'.repeat(1024)}\n`);
  assert.equal((await run(tooLongLine.bytes, { uncompressedBytes: tooLongLine.uncompressedBytes })).result.code, 'line_too_long');
  // Content + newline <= 1024 is the boundary: 1023 bytes pass the length gate, then fail JSON parsing.
  const boundaryLine = packOfText(`${'a'.repeat(1023)}\n`);
  assert.equal((await run(boundaryLine.bytes, { uncompressedBytes: boundaryLine.uncompressedBytes })).result.code, 'record_invalid');

  assert.equal((await run(pack.bytes, { limits: { records: 3 } })).result.code, 'record_limit_exceeded');
  assert.equal((await run(pack.bytes, { limits: { uncompressedBytes: 10 } })).result.code, 'uncompressed_limit_exceeded');
  assert.equal((await run(pack.bytes, { uncompressedBytes: pack.uncompressedBytes + 10 })).result.code, 'uncompressed_size_mismatch');
  assert.equal(
    (await run(pack.bytes, { categoryCounts: { adult: 3, gambling: 1, social: 2 } })).result.code,
    'category_count_mismatch',
  );
  assert.equal(
    (await run(pack.bytes, { categoryCounts: { adult: 1, gambling: 1, social: 2 } })).result.code,
    'category_count_mismatch',
  );

  assert.deepEqual(
    await run(new Uint8Array(gzipSync(Buffer.from('')))),
    {
      result: { ok: false, code: 'empty_pack' },
      batches: [],
    },
  );
  assert.equal((await run(new Uint8Array([1, 2, 3, 4]))).result.code, 'pack_decompress_failed');

  const writeFail = await streamImportDatasetPack({
    packBytes: pack.bytes,
    categoryCounts: countsOf(RECORDS),
    uncompressedBytes: pack.uncompressedBytes,
    batchSize: 2,
    onBatch: async () => {
      throw new Error('disk full');
    },
  });
  assert.deepEqual(writeFail, { ok: false, code: 'staging_write_failed' });
});

test('streamImportDatasetPack accepts a final line without a trailing newline', async () => {
  const text = ndjsonOf(RECORDS, false);
  const pack = packOfText(text);
  const { result } = await run(pack.bytes, { uncompressedBytes: pack.uncompressedBytes });
  assert.equal(result.ok, true);
  assert.equal(result.recordCount, 5);

  const partial = packOfText(`${'b'.repeat(1024)}`);
  assert.equal((await run(partial.bytes, { uncompressedBytes: partial.uncompressedBytes })).result.code, 'line_too_long');
});

test('streamImportDatasetPack handles multi-chunk packs across source chunk boundaries', async () => {
  let seed = 123456789;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const randomLabel = (length) => {
    let out = '';
    for (let i = 0; i < length; i += 1) out += ALPHABET[next() % ALPHABET.length];
    return out;
  };
  const records = [];
  for (let i = 0; i < 24000; i += 1) {
    records.push({
      categoryId: 'adult',
      domain: `r${i.toString(36)}${randomLabel(8)}.${randomLabel(10)}.example.com`,
    });
  }
  records.sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));
  records.push({ categoryId: 'gambling', domain: 'bet.example.com' });
  records.push({ categoryId: 'social', domain: 'chat.example.com' });
  const text = ndjsonOf(records);
  const pack = packOfText(text);
  assert.ok(pack.bytes.length > 256 * 1024, 'fixture must span more than one source chunk');
  let batchRecords = 0;
  const result = await streamImportDatasetPack({
    packBytes: pack.bytes,
    categoryCounts: countsOf(records),
    uncompressedBytes: pack.uncompressedBytes,
    onBatch: async (batch) => {
      batchRecords += batch.length;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.recordCount, records.length);
  assert.equal(batchRecords, records.length);
  assert.equal(result.uncompressedBytes, pack.uncompressedBytes);
});

test('isValidDatasetDomain enforces hostname syntax and length', () => {
  assert.equal(isValidDatasetDomain('alpha.example.com'), true);
  assert.equal(isValidDatasetDomain('a-b.co'), true);
  assert.equal(isValidDatasetDomain('x1.y2'), true);
  assert.equal(isValidDatasetDomain('localhost'), false);
  assert.equal(isValidDatasetDomain('1.2'), false);
  assert.equal(isValidDatasetDomain('-a.example.com'), false);
  assert.equal(isValidDatasetDomain('a-.example.com'), false);
  assert.equal(isValidDatasetDomain('a..example.com'), false);
  assert.equal(isValidDatasetDomain('Upper.example.com'), false);
  assert.equal(isValidDatasetDomain(''), false);
  assert.equal(isValidDatasetDomain(42), false);
  const maxDomain = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  assert.equal(maxDomain.length, 253);
  assert.equal(isValidDatasetDomain(maxDomain), true);
  assert.equal(isValidDatasetDomain(`${maxDomain}e`), false);
});
