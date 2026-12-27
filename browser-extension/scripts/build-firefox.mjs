import { buildExtension } from './lib/build.mjs';

const result = await buildExtension('firefox');
console.log(`built firefox extension v${result.version} → ${result.outDir}`);
