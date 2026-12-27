'use strict';
// Strict JSON (duplicate keys, lone surrogates, non-integer numbers rejected) and RFC 8785
// JCS over the protocol value set. JS port of browser-extension/src/core/crypto/json.ts +
// jcs.ts: the server and extension must accept and reject exactly the same documents.

class StrictJsonError extends Error {}

function parseStrictJson(text) {
  return new StrictJsonParser(text).parseDocument();
}

class StrictJsonParser {
  constructor(text) {
    this.text = text;
    this.pos = 0;
  }

  parseDocument() {
    this.skipWhitespace();
    if (this.pos >= this.text.length) throw new StrictJsonError('empty JSON input');
    const value = this.parseValue();
    this.skipWhitespace();
    if (this.pos !== this.text.length) throw new StrictJsonError('trailing data after JSON value');
    return value;
  }

  skipWhitespace() {
    while (this.pos < this.text.length) {
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.pos++;
      else break;
    }
  }

  parseValue() {
    if (this.pos >= this.text.length) throw new StrictJsonError('unexpected end of input');
    const c = this.text[this.pos];
    if (c === '{') return this.parseObject();
    if (c === '[') return this.parseArray();
    if (c === '"') return this.parseString();
    if (c === 't') return this.parseLiteral('true', true);
    if (c === 'f') return this.parseLiteral('false', false);
    if (c === 'n') return this.parseLiteral('null', null);
    if (c === '-' || (c >= '0' && c <= '9')) return this.parseNumber();
    throw new StrictJsonError(`unexpected character at ${this.pos}`);
  }

  parseLiteral(word, value) {
    if (!this.text.startsWith(word, this.pos)) throw new StrictJsonError(`invalid literal at ${this.pos}`);
    this.pos += word.length;
    return value;
  }

  parseObject() {
    this.pos++;
    const fields = Object.create(null);
    this.skipWhitespace();
    if (this.text[this.pos] === '}') {
      this.pos++;
      return fields;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.text[this.pos] !== '"') throw new StrictJsonError(`expected string key at ${this.pos}`);
      const key = this.parseString();
      if (Object.prototype.hasOwnProperty.call(fields, key)) throw new StrictJsonError(`duplicate key: ${key}`);
      this.skipWhitespace();
      if (this.text[this.pos] !== ':') throw new StrictJsonError(`expected colon at ${this.pos}`);
      this.pos++;
      this.skipWhitespace();
      fields[key] = this.parseValue();
      this.skipWhitespace();
      const c = this.text[this.pos];
      if (c === ',') {
        this.pos++;
        continue;
      }
      if (c === '}') {
        this.pos++;
        return fields;
      }
      throw new StrictJsonError(`expected comma or closing brace at ${this.pos}`);
    }
  }

  parseArray() {
    this.pos++;
    const items = [];
    this.skipWhitespace();
    if (this.text[this.pos] === ']') {
      this.pos++;
      return items;
    }
    for (;;) {
      this.skipWhitespace();
      items.push(this.parseValue());
      this.skipWhitespace();
      const c = this.text[this.pos];
      if (c === ',') {
        this.pos++;
        continue;
      }
      if (c === ']') {
        this.pos++;
        return items;
      }
      throw new StrictJsonError(`expected comma or closing bracket at ${this.pos}`);
    }
  }

  parseString() {
    this.pos++;
    let out = '';
    for (;;) {
      if (this.pos >= this.text.length) throw new StrictJsonError('unterminated string');
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x22) {
        this.pos++;
        return out;
      }
      if (c < 0x20) throw new StrictJsonError('unescaped control character in string');
      if (c === 0x5c) {
        this.pos++;
        if (this.pos >= this.text.length) throw new StrictJsonError('unterminated escape');
        const e = this.text[this.pos++];
        if (e === '"') out += '"';
        else if (e === '\\') out += '\\';
        else if (e === '/') out += '/';
        else if (e === 'b') out += '\b';
        else if (e === 'f') out += '\f';
        else if (e === 'n') out += '\n';
        else if (e === 'r') out += '\r';
        else if (e === 't') out += '\t';
        else if (e === 'u') out += this.parseUnicodeEscape();
        else throw new StrictJsonError(`invalid escape sequence at ${this.pos}`);
        continue;
      }
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = this.text.charCodeAt(this.pos + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) throw new StrictJsonError('lone high surrogate');
        out += this.text[this.pos] + this.text[this.pos + 1];
        this.pos += 2;
        continue;
      }
      if (c >= 0xdc00 && c <= 0xdfff) throw new StrictJsonError('lone low surrogate');
      out += this.text[this.pos++];
    }
  }

  parseUnicodeEscape() {
    const unit = this.readHex4(this.pos);
    this.pos += 4;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (this.text.slice(this.pos, this.pos + 2) !== '\\u') throw new StrictJsonError('lone high surrogate');
      const low = this.readHex4(this.pos + 2);
      if (!(low >= 0xdc00 && low <= 0xdfff)) throw new StrictJsonError('lone high surrogate');
      this.pos += 6;
      return String.fromCharCode(unit, low);
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) throw new StrictJsonError('lone low surrogate');
    return String.fromCharCode(unit);
  }

  readHex4(at) {
    if (at + 4 > this.text.length) throw new StrictJsonError('invalid unicode escape');
    const hex = this.text.slice(at, at + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new StrictJsonError('invalid unicode escape');
    return parseInt(hex, 16);
  }

  parseNumber() {
    const start = this.pos;
    if (this.text[this.pos] === '-') this.pos++;
    const digitsStart = this.pos;
    while (this.pos < this.text.length) {
      const c = this.text.charCodeAt(this.pos);
      if (c >= 0x30 && c <= 0x39) this.pos++;
      else break;
    }
    if (this.pos === digitsStart) throw new StrictJsonError(`invalid number at ${start}`);
    if (this.text[digitsStart] === '0' && this.pos - digitsStart > 1) {
      throw new StrictJsonError(`leading zero in number at ${start}`);
    }
    const next = this.text[this.pos];
    if (next === '.' || next === 'e' || next === 'E') {
      throw new StrictJsonError(`non-integer JSON number rejected at ${start}`);
    }
    const value = Number(this.text.slice(start, this.pos));
    if (!Number.isSafeInteger(value)) throw new StrictJsonError(`number outside safe integer range at ${start}`);
    return value;
  }
}

const SHORT_ESCAPES = {
  0x08: '\\b',
  0x09: '\\t',
  0x0a: '\\n',
  0x0c: '\\f',
  0x0d: '\\r',
  0x22: '\\"',
  0x5c: '\\\\',
};

function canonicalString(value) {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new Error('lone high surrogate');
      out += value[i] + value[i + 1];
      i++;
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) throw new Error('lone low surrogate');
    const short = SHORT_ESCAPES[c];
    if (short) out += short;
    else if (c < 0x20) out += '\\u' + c.toString(16).padStart(4, '0');
    else out += value[i];
  }
  return out + '"';
}

/** RFC 8785 JCS over the protocol value set: safe integers only, no floats. */
function canonicalize(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new StrictJsonError('non-safe-integer number');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'string') return canonicalString(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      if (value[key] === undefined) throw new StrictJsonError(`undefined value for key ${key}`);
    }
    return '{' + keys.map((key) => canonicalString(key) + ':' + canonicalize(value[key])).join(',') + '}';
  }
  throw new StrictJsonError('unsupported value type');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

module.exports = { StrictJsonError, parseStrictJson, canonicalize, isPlainObject };
