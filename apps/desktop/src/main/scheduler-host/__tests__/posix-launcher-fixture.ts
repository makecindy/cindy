import { fileURLToPath } from 'node:url';

export const posixScopeLauncher = fileURLToPath(new URL('../../../../native/posix-scope-launcher/dist/' +
  `${process.platform}-${process.arch}/cindy-posix-scope-launcher`, import.meta.url));
