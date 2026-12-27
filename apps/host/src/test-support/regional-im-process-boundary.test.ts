import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hostDir = fileURLToPath(new URL('../../', import.meta.url));

const probe = `
  import { readFileSync } from 'node:fs';
  import path from 'node:path';
  import { hostOutbound } from './src/outbound.mjs';
  import { syntheticOutboundFetch } from './src/test-support/regional-im-process-boundary.ts';
  const events = path.join(process.env.CINDY_REGIONAL_BOUNDARY_DIR, 'boundary-events.jsonl');
  const sent = () => {
    try {
      return readFileSync(events, 'utf8').trim().split('\\n').filter(Boolean)
        .map(line => JSON.parse(line)).filter(event => event.type === 'outbound_fetch').length;
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
  };
  const url = 'https://work.weixin.qq.com/ai/qc/generate';
  let admissions = 0;
  let withdrawn = false;
  const send = hostOutbound.admittedOutboundUndiciFetch(() => {
    admissions += 1;
    if (withdrawn) throw new Error('admission withdrawn');
  });
  const result = {
    synthetic: hostOutbound.outboundFetch === syntheticOutboundFetch,
    kind: typeof send,
    created: { admissions, sent: sent() },
  };
  if (!result.synthetic) {
    process.stdout.write('RESULT ' + JSON.stringify(result) + '\\n');
    process.exit(0);
  }
  const response = await send(url, { method: 'POST' });
  result.admitted = { status: response.status, admissions, sent: sent() };
  withdrawn = true;
  const refusal = await send(url, { method: 'POST' }).then(() => 'sent', error => error.message);
  result.withdrawn = { refusal, admissions, sent: sent() };
  process.stdout.write('RESULT ' + JSON.stringify(result) + '\\n');
`;

test('regional IM process boundary keeps the admitted undici fetch factory shape and admits every dispatch', {
  timeout: 60_000,
}, async t => {
  const boundaryDir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'cindy-regional-boundary-')));
  t.after(() => rm(boundaryDir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [
    '--import', 'tsx',
    '--import', './src/loaders/register-raw.mjs',
    '--import', './src/test-support/regional-im-process-boundary.ts',
    '--input-type=module',
    '--eval', probe,
  ], {
    cwd: hostDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      HOME: boundaryDir,
      CINDY_REGIONAL_BOUNDARY_DIR: boundaryDir,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, `boundary probe failed:\n${stderr}`);
  const line = stdout.split('\n').find(row => row.startsWith('RESULT '));
  assert.ok(line, `boundary probe printed no result:\n${stdout}\n${stderr}`);
  assert.deepEqual(JSON.parse(line.slice('RESULT '.length)), {
    synthetic: true,
    kind: 'function',
    created: { admissions: 0, sent: 0 },
    admitted: { status: 200, admissions: 1, sent: 1 },
    withdrawn: { refusal: 'admission withdrawn', admissions: 2, sent: 1 },
  });
});
