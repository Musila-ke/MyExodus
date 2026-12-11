// Runs the shared golden-vector corpus through the Node normalizer and fails on any mismatch.
// Usage: node tools/domain-dataset/verify-vectors.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizeHostname, reversedSuffixCandidates } from './normalize.mjs';

const vectorsPath = fileURLToPath(
  new URL('../../app/src/main/assets/domain_intelligence/uts46_golden_vectors.json', import.meta.url),
);
const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8'));
let failures = 0;
for (const { input, expected } of vectors) {
  const actual = normalizeHostname(input);
  if (actual !== expected) {
    failures++;
    console.error(`MISMATCH input=${JSON.stringify(input)} expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  }
}
const host = 'a.b.example.com';
const candidates = reversedSuffixCandidates(host).join(',');
const expectedCandidates = 'com.example.b.a,com.example.b,com.example';
if (candidates !== expectedCandidates) {
  failures++;
  console.error(`CANDIDATE MISMATCH expected=${expectedCandidates} actual=${candidates}`);
}
if (failures) {
  console.error(`FAIL: ${failures} mismatch(es) across ${vectors.length} vectors`);
  process.exit(1);
}
console.log(`PASS: ${vectors.length} golden vectors + candidate order`);
