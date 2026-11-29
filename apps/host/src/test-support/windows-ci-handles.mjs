// Temporary Windows CI probe. Run the same test child with different output
// streams, without changing its assertions or using a forced test-runner exit.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const probeReceipt = 'CINDY_COMPANION_TEST_STDIO_PROBE';

function line(phase, extra = {}) {
  writeSync(2, '[host-ci-handles] ' + JSON.stringify({ phase, ...extra }) + '\n');
}

function runProbe(root, name, output) {
  const receipt = path.join(root, name + '.receipt');
  const descriptors = [];
  const stdio = ['pipe', ...output.map((stream, index) => {
    if (stream === 'pipe') return stream;
    const fd = openSync(path.join(root, name + '-' + index), 'w');
    descriptors.push(fd);
    return fd;
  })];
  const started = Date.now();
  let child;
  try {
    child = spawn(process.execPath, [...process.execArgv, process.argv[1]], {
      env: { ...process.env, [probeReceipt]: receipt }, stdio,
    });
  } finally {
    for (const fd of descriptors) closeSync(fd);
  }
  child.stdout?.resume();
  child.stderr?.resume();
  return new Promise(resolve => {
    let exit = null;
    let settled = false;
    const timer = setTimeout(() => {
      // This bound is for the duplicate diagnostic child, not the actual test.
      finish(true);
      if (!exit && child.pid) child.kill();
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 105_000);
    child.once('exit', (code, signal) => { exit = { code, signal }; });
    child.once('close', () => finish(false));
    child.once('error', error => finish(false, error.code));

    function finish(timedOut, error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let stages = [];
      try { stages = readFileSync(receipt, 'utf8').trimEnd().split('\n'); } catch { /* child did not reach the preload */ }
      const result = { name, pid: child.pid, exit, timedOut, stages, error, elapsedMs: Date.now() - started };
      line('stdio-probe', result);
      resolve(result);
    }
  });
}

export async function installFileDiagnostics() {
  const { after } = await import('node:test');
  const receipt = process.env[probeReceipt];
  if (receipt) {
    appendFileSync(receipt, 'preload\n');
    after(() => appendFileSync(receipt, 'hooks-finished\n'));
    process.once('beforeExit', code => appendFileSync(receipt, 'before-exit=' + code + '\n'));
    return;
  }
  after(() => {
    line('file-end', { pid: process.pid });
    setTimeout(async () => {
      line('stalled', { pid: process.pid, resources: process.getActiveResourcesInfo() });
      const root = mkdtempSync(path.join(tmpdir(), 'cindy-companion-stdio-'));
      try {
        const [pipes, files] = await Promise.all([
          runProbe(root, 'pipes', ['pipe', 'pipe']),
          runProbe(root, 'files', ['file', 'file']),
        ]);
        if (pipes.timedOut && files.exit?.code === 0) {
          await Promise.all([
            runProbe(root, 'stdout-file', ['file', 'pipe']),
            runProbe(root, 'stderr-file', ['pipe', 'file']),
          ]);
        }
      } finally {
        try { rmSync(root, { recursive: true, force: true }); } catch { /* CI-only scratch */ }
      }
    }, 45_000).unref();
  });
  process.once('beforeExit', code => line('before-exit', { pid: process.pid, code }));
}
