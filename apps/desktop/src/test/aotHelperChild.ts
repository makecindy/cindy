import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAotHelperProcess, type AotHelperChild } from '../main/aot-helpers/aotHelperProcess.js';

const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

export function spawnTypeScriptHelper(
  relativePath: string,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): AotHelperChild {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', tsxLoader, '--no-warnings', path.resolve(process.cwd(), relativePath), '--stdio'],
    {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  return createAotHelperProcess(child, { captureStderr: true });
}
