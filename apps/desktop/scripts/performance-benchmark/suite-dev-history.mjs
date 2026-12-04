/** Run the existing Vite-only route probe during the lifetime of its own mock Desktop. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { main as startup } from './full-desktop-startup.mjs';

const [hardware, flag, directory, ...extra] = process.argv.slice(2);
const runId = process.env.CINDY_SUITE_RUN_ID;
assert(/^[0-9a-f-]{36}$/.test(runId) && flag === '--out' && directory && !extra.length);
const sandbox = 'abgf2_' + runId.replaceAll('-', '').slice(0, 20);
const out = path.resolve(directory);
await mkdir(out);
process.env.XDT_CDP_PORT = '00';
const result = await startup(
  [
    '--profile',
    'fresh',
    '--sandbox',
    sandbox,
    '--hardware-id',
    hardware,
    '--out',
    path.join(out, 'launch'),
  ],
  async ({ profileDir, pid }) => {
    const [port] = (await readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8'))
      .trim()
      .split(/\r?\n/);
    assert(/^\d+$/.test(port));
    const entry = fileURLToPath(new URL('./desktop-history-viewport.mjs', import.meta.url));
    await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', entry, 'formal', '1800', sandbox, port, path.join(out, 'history')],
      { timeout: 600000, windowsHide: true },
    );
    return { pid, historyCompleted: true };
  },
);
assert(
  result.eligible && result.lazyObservation?.historyCompleted,
  'Owned dev history collection or startup cleanup failed',
);
