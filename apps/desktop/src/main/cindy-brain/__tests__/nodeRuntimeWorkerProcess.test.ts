import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { GHOST_NODE_CHILD_MODE_FLAG } from '../../../shared/ghost.js';

it('runs raw stdio entries as CommonJS main while loading ordinary workers as modules', async ({ onTestFinished }) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cindy node entry '));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const worker = path.join(dir, 'worker.cjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../nodeRuntimeWorkerProcess.desktop.ts', import.meta.url))],
    outfile: worker, bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  });
  const port = path.join(dir, 'port.cjs');
  await writeFile(port, `
    process.parentPort = {
      postMessage() {},
      on(event, receive) {
        setImmediate(() => receive({ data: { type: 'stdin-b64', chunk: Buffer.from('initialize').toString('base64') } }));
      }
    };
  `);
  const entry = path.join(dir, 'plugin.cjs');
  await writeFile(entry, `
    if (require.main === module) {
      process.stdin.once('data', data => {
        process.stdout.write(JSON.stringify([data.toString(), ...process.argv.slice(1), !!globalThis.__CINDY_NODE__]));
      });
    } else {
      process.stdout.write('loaded as module');
    }
  `);
  const run = (...args: string[]) => promisify(execFile)(process.execPath, ['--require', port, worker, entry, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 3000,
  });
  expect((await run()).stdout).toBe('loaded as module');
  expect((await run(GHOST_NODE_CHILD_MODE_FLAG, 'one arg')).stdout)
    .toBe(JSON.stringify(['initialize', entry, 'one arg', false]));
});
