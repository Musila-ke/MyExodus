import { packageExtension } from './lib/package.mjs';

const result = packageExtension('chromium');
console.log(`packaged ${result.fileName} (${result.entryCount} files, ${result.zipBytes} bytes)`);
