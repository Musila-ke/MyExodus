// Step 5 unit coverage (plan §7 step 5 store packaging): deterministic ZIP writer round-trip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { crc32, createZip } from '../../scripts/lib/zip.mjs';

function readZip(buffer) {
  const eocd = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(eocd), 0x06054b50);
  assert.equal(buffer.readUInt16LE(eocd + 20), 0, 'archive comment must be empty');
  const count = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  assert.equal(cdOffset + cdSize, eocd);
  const entries = [];
  let cursor = cdOffset;
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    assert.equal(flags & 0x0800, 0x0800, 'UTF-8 flag set');

    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const payload = buffer.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(payload) : Buffer.from(payload);
    assert.equal(data.length, size);
    assert.equal(crc32(data), crc);
    entries.push({ name, data, method });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

test('createZip round-trips files, sorts by name and stores incompressible data uncompressed', () => {
  const compressible = Buffer.from('blocked '.repeat(400));
  const noise = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 97 + 13) % 256));
  const zip = createZip([
    { name: 'ui/blocked.js', data: compressible },
    { name: 'manifest.json', data: Buffer.from('{"name":"MyExodus"}') },
    { name: 'noise.bin', data: noise },
  ]);
  const entries = readZip(zip);
  assert.deepEqual(entries.map((e) => e.name), ['manifest.json', 'noise.bin', 'ui/blocked.js']);
  assert.equal(entries[0].data.toString('utf8'), '{"name":"MyExodus"}');
  assert.equal(entries[1].method, 0);
  assert.deepEqual(entries[1].data, noise);
  assert.equal(entries[2].method, 8);
  assert.equal(entries[2].data.toString('utf8'), compressible.toString('utf8'));
});

test('createZip output is deterministic regardless of input order', () => {
  const files = [
    { name: 'a.txt', data: Buffer.from('alpha') },
    { name: 'dir/b.txt', data: Buffer.from('beta') },
    { name: 'dir/c.txt', data: Buffer.from('gamma') },
  ];
  const first = createZip(files);
  const second = createZip([...files].reverse());
  assert.deepEqual(first, second);
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('createZip rejects unsafe or duplicate entry names', () => {
  assert.throws(() => createZip([{ name: '../evil.js', data: 'x' }]), /invalid zip entry name/);
  assert.throws(() => createZip([{ name: '/abs.js', data: 'x' }]), /invalid zip entry name/);
  assert.throws(() => createZip([{ name: 'a\\b.js', data: 'x' }]), /invalid zip entry name/);
  assert.throws(() => createZip([{ name: 'a//b.js', data: 'x' }]), /invalid zip entry name/);
  assert.throws(() => createZip([{ name: '', data: 'x' }]), /invalid zip entry name/);
  assert.throws(
    () => createZip([{ name: 'dup.txt', data: 'a' }, { name: 'dup.txt', data: 'b' }]),
    /duplicate zip entry/,
  );
});

test('createZip handles empty archives and UTF-8 names', () => {
  const empty = createZip([]);
  assert.equal(empty.length, 22);
  assert.deepEqual(readZip(empty), []);

  const unicode = readZip(createZip([{ name: 'café.txt', data: 'ok' }]));
  assert.equal(unicode[0].name, 'café.txt');
  assert.equal(unicode[0].data.toString('utf8'), 'ok');
});
