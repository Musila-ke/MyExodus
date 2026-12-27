import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
