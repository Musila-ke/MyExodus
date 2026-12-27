export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export class StrictJsonError extends Error {}

export function parseStrictJson(text: string): JsonValue {
  return new StrictJsonParser(text).parseDocument();
}

class StrictJsonParser {
  private pos = 0;

  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  parseDocument(): JsonValue {
    this.skipWhitespace();
    if (this.pos >= this.text.length) throw new StrictJsonError('empty JSON input');
    const value = this.parseValue();
    this.skipWhitespace();
    if (this.pos !== this.text.length) throw new StrictJsonError('trailing data after JSON value');
    return value;
  }

  private skipWhitespace(): void {
    while (this.pos < this.text.length) {
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.pos++;
      else break;
    }
  }

  private parseValue(): JsonValue {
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

  private parseLiteral(word: string, value: JsonValue): JsonValue {
    if (!this.text.startsWith(word, this.pos)) throw new StrictJsonError(`invalid literal at ${this.pos}`);
    this.pos += word.length;
    return value;
  }

  private parseObject(): { [key: string]: JsonValue } {
    this.pos++;
    const fields = Object.create(null) as { [key: string]: JsonValue };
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

  private parseArray(): JsonValue[] {
    this.pos++;
    const items: JsonValue[] = [];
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

  private parseString(): string {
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

  private parseUnicodeEscape(): string {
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

  private readHex4(at: number): number {
    if (at + 4 > this.text.length) throw new StrictJsonError('invalid unicode escape');
    const hex = this.text.slice(at, at + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new StrictJsonError('invalid unicode escape');
    return parseInt(hex, 16);
  }

  private parseNumber(): number {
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
