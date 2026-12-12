import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const addon = process.env.CINDY_TEST_UTILITY_JOB_ADDON ?? resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node');
const requireNative = createRequire(resolve('package.json'));

it.skipIf(process.platform !== 'win32')('uses an Electron utility process for the Job handshake and fails closed on a wrong nonce', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cindy-utility-job-'));
  const marker = join(dir, 'marker');
  const entry = join(dir, 'main.cjs');
  const worker = join(dir, 'worker.cjs');
  writeFileSync(worker, `
    const { UtilityJobHost } = require(process.env.TEST_ADDON);
    let host;
    process.parentPort.on('message', event => {
      const m = event.data;
      if (m.type === 'start') {
        host = new UtilityJobHost(m.pid);
        process.parentPort.postMessage({type:'opened', nonce:m.nonce});
      } else if (m.type === 'ack') {
        if (m.nonce !== process.env.TEST_NONCE) process.exit(7);
        host.join(m.handle);
        process.parentPort.postMessage({type:'joined', nonce:m.nonce});
      } else if (m.type === 'allow') {
        if (m.nonce !== process.env.TEST_NONCE) process.exit(8);
        require('node:fs').writeFileSync(process.env.TEST_MARKER, 'executed');
        process.exit(0);
      }
    });
    setTimeout(() => process.exit(9), 5000);
  `);
  writeFileSync(entry, `
    const { app, utilityProcess } = require('electron');
    const { UtilityJob } = require(process.env.TEST_ADDON);
    app.whenReady().then(() => {
      const job = new UtilityJob();
      const child = utilityProcess.fork(process.env.TEST_WORKER, [], {env:process.env, stdio:'pipe'});
      const timeout = setTimeout(() => { child.kill(); app.exit(20); }, 8000);
      child.on('spawn', () => child.postMessage({type:'start', pid:process.pid, nonce:process.env.TEST_NONCE}));
      child.on('message', m => {
        if (m.type === 'opened' && m.nonce === process.env.TEST_NONCE) {
          child.postMessage({type:'ack', nonce:process.env.TEST_BAD ? 'wrong' : m.nonce, handle:job.handle});
        } else if (m.type === 'joined' && m.nonce === process.env.TEST_NONCE && job.containsOnlyProcess(child.pid)) {
          child.postMessage({type:'allow', nonce:m.nonce});
        } else { child.kill(); }
      });
      child.on('exit', code => {
        clearTimeout(timeout);
        app.exit(process.env.TEST_BAD ? (code === 7 ? 0 : 21) : code);
      });
    });
  `);
  const run = (bad: boolean) => new Promise<number | null>((done, reject) => {
    const child = spawn(requireNative('electron') as string, [entry], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, TEST_ADDON: addon, TEST_WORKER: worker,
        TEST_MARKER: marker, TEST_NONCE: 'test-once', TEST_BAD: bad ? '1' : '' },
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('exit', done);
  });
  try {
    expect(await run(true)).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(await run(false)).toBe(0);
    expect(existsSync(marker)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 25000);
