import { buildExtension } from './lib/build.mjs';

const result = await buildExtension('chromium');
console.log(`built chromium extension v${result.version} → ${result.outDir}`);
