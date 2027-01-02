import { fileURLToPath } from 'node:url';

export const windowsJobAddon = fileURLToPath(new URL('../../../../native/windows-process-job/dist/' +
  `${process.arch}/cindy-windows-process-job.node`, import.meta.url));
