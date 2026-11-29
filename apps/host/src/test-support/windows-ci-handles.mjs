// Temporary Windows CI probe. Run disposable copies of successively longer
// prefixes. The required companion test still executes every assertion.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const probeReceipt = 'CINDY_COMPANION_TEST_STDIO_PROBE';

function line(phase, extra = {}) {
  writeSync(2, '[host-ci-handles] ' + JSON.stringify({ phase, ...extra }) + '\n');
}

function runProbe(root, name, script) {
  const receipt = path.join(root, name + '.receipt');
  const output = openSync(path.join(root, name + '.output'), 'w');
  const started = Date.now();
  let child;
  try {
    child = spawn(process.execPath, [...process.execArgv, script], {
      env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8', [probeReceipt]: receipt }, stdio: ['pipe', output, output],
    });
  } finally {
    closeSync(output);
  }
  return new Promise(resolve => {
    let exit = null;
    let settled = false;
    const timer = setTimeout(() => {
      // This bound is for the duplicate diagnostic child, not the actual test.
      finish(true);
      if (!exit && child.pid) child.kill();
      child.stdin?.destroy();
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
      line('prefix-probe', result);
      resolve(result);
    }
  });
}

export async function installFileDiagnostics() {
  const { after } = await import('node:test');
  const receipt = process.env[probeReceipt];
  if (!receipt) return;
  appendFileSync(receipt, 'preload\n');
  after(() => appendFileSync(receipt, 'hooks-finished\n'));
  process.once('beforeExit', code => appendFileSync(receipt, 'before-exit=' + code + '\n'));
}

async function runPrefixes(fixture) {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-companion-prefix-'));
  const scripts = [];
  try {
    const source = readFileSync(fixture, 'utf8');
    const stages = [
      ['profile-change', "  executions = [{ id: 'direct-execution'"],
      ['first-room-read', '  changed([hint]); // The deferred work keeps its original claim'],
      ['first-turn-started', "  await invoke('maker:input:enqueue', [canonical, { clientId: 'mobile-queued'"],
      ['phone-queued', '  assert.deepEqual(await invoke(COMPANION_CLOUD_CAPS_CHANNEL)'],
      ['first-turn-settled', '  await runtime.refresh();'],
      ['first-delivery', '  loseFailure = true;'],
    ];
    const probes = stages.map(([name, marker]) => {
      const index = source.indexOf('\n' + marker);
      if (index < 0) throw new Error('Missing diagnostic checkpoint ' + name);
      const copy = path.join(path.dirname(fixture), '.companion-ci-' + process.pid + '-' + name + '.mjs');
      writeFileSync(copy, source.slice(0, index) + '\n  return;\n' + source.slice(index + 1), { flag: 'wx' });
      scripts.push(copy);
      return [name, copy];
    });
    for (let index = 0; index < probes.length; index += 2) {
      await Promise.all(probes.slice(index, index + 2).map(([name, copy]) => runProbe(root, name, copy)));
    }
  } finally {
    for (const script of scripts) {
      try { rmSync(script, { force: true }); } catch { /* CI-only scratch */ }
    }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* CI-only scratch */ }
  }
}

if (import.meta.main) {
  await runPrefixes(path.resolve(process.argv[2]));
}
