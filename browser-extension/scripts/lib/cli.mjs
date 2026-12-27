// Tiny `--flag value` parser shared by the dataset scripts. Unknown flags and missing
// values fail closed so a typo cannot silently publish with defaults.
export function parseFlags(argv, allowed) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string' || !arg.startsWith('--') || arg.length < 3) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    const name = arg.slice(2);
    if (!allowed.includes(name)) throw new Error(`unknown flag: --${name}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for --${name}`);
    if (Object.prototype.hasOwnProperty.call(flags, name)) throw new Error(`duplicate flag: --${name}`);
    flags[name] = value;
    i += 1;
  }
  return flags;
}

export function writeCliFailure(e) {
  const code = e && typeof e.code === 'string' ? e.code : 'UNEXPECTED';
  process.stderr.write(JSON.stringify({ ok: false, code, detail: e && e.message ? e.message : String(e) }) + '\n');
  process.exit(1);
}
