import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
export const PNG = require('pngjs').PNG;
