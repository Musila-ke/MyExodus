import type { JsonValue } from './json.ts';
import { base64UrlToBytes } from './encoding.ts';
import { P256_UNCOMPRESSED_POINT_LENGTH } from './ecdh.ts';

export type JsonObjectValue = { [key: string]: JsonValue };

const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function requireExactObject(value: JsonValue, keys: readonly string[], what: string): JsonObjectValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${what}: expected object`);
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) {
    throw new Error(`${what}: unexpected field set`);
  }
  return value as JsonObjectValue;
}

export function requireStringField(value: JsonValue, what: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${what}: expected non-empty string`);
  return value;
}

export function requireBooleanField(value: JsonValue, what: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${what}: expected boolean`);
  return value;
}

export function requireIntegerField(value: JsonValue, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error(`${what}: expected integer`);
  return value;
}

export function requireArrayField(value: JsonValue, what: string): JsonValue[] {
  if (!Array.isArray(value)) throw new Error(`${what}: expected array`);
  return value;
}

export function requireRfc3339Utc(value: string, what: string): string {
  if (!RFC3339_UTC.test(value)) throw new Error(`${what}: expected an RFC 3339 UTC timestamp`);
  return value;
}

export function requireUncompressedPointBase64Url(value: string, what: string): string {
  const bytes = base64UrlToBytes(value);
  if (bytes.length !== P256_UNCOMPRESSED_POINT_LENGTH || bytes[0] !== 0x04) {
    throw new Error(`${what}: expected a base64url uncompressed P-256 point`);
  }
  return value;
}
