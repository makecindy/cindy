import os from 'node:os';
import path from 'node:path';
// eslint-disable-next-line no-restricted-imports -- workbook parsing must run in an isolated utility process so heap exhaustion cannot stall the main process.
import { utilityProcess } from 'electron';

import { createReadXlsxSheetExecutor, type ReadSheetProcessChildLike } from './readSheetProcessCore.js';

function forkReadSheetUtilityProcess(): ReadSheetProcessChildLike {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'LC_ALL',
  ] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return utilityProcess.fork(path.join(__dirname, 'readSheetUtilityProcess.js'), [], {
    serviceName: 'cindy-read-sheet',
    env,
    cwd: os.tmpdir(),
    execArgv: ['--max-old-space-size=128', '--max-semi-space-size=8'],
    stdio: ['ignore', 'ignore', 'pipe'],
  });
}

export const readXlsxSheet = createReadXlsxSheetExecutor(forkReadSheetUtilityProcess);
