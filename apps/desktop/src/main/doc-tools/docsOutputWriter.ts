import path from 'node:path';

// eslint-disable-next-line no-restricted-imports -- final writes need a one-shot cwd-bound process, not a database worker.
import { utilityProcess } from 'electron';

import type { WriteDocsOutputFn } from '@cindy/mcps';

import {
  createDocsOutputWriter,
  type DocsOutputWriterChildLike,
} from './docsOutputWriterCore.js';

function forkDocsOutputWriter(rootDir: string): DocsOutputWriterChildLike {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
  ] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return utilityProcess.fork(path.join(__dirname, 'docsOutputWriterUtilityProcess.js'), [], {
    cwd: rootDir,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    serviceName: 'cindy-docs-output-writer',
  });
}

export const writeDocsOutput: WriteDocsOutputFn = createDocsOutputWriter(forkDocsOutputWriter);
