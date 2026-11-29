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
      let reached = false;
      try { reached = readFileSync(receipt + '.checkpoint', 'utf8') === name; } catch { /* branch did not reach the selected assertion */ }
      let watchers;
      try { watchers = JSON.parse(readFileSync(receipt + '.watchers', 'utf8')); } catch { /* no watcher receipt */ }
      const result = { name, pid: child.pid, exit, timedOut, stages, reached, watchers, error, elapsedMs: Date.now() - started };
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
    function replace(text, line, value) {
      if (!text.includes(line)) throw new Error('Missing fixture checkpoint');
      return text.replace(line, value);
    }
    const header = "import diagnosticFs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\n";
    const watcherProbe = `  const watched = new Map();
  const originalWatch = diagnosticFs.watch;
  diagnosticFs.watch = (file, ...args) => {
    const watcher = originalWatch(file, ...args);
    if (typeof file === 'string') {
      const relative = path.relative(home, file);
      if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
        watched.set(watcher, { relative, recursive: args[0]?.recursive === true });
        watcher.once('close', () => watched.delete(watcher));
      }
    }
    return watcher;
  };
  syncBuiltinESMExports();
`;
    const observed = header + replace(source, "  const owner = 'companion-start-fixture';", watcherProbe
      + "  const owner = 'companion-start-fixture';");
    const marker = '        await rm(home, { recursive: true, force: true });';
    const variants = [['watchers-open', false], ['watchers-closed', true]];
    const probes = variants.map(([name, close]) => {
      const cleanup = `        diagnosticFs.watch = originalWatch;
        syncBuiltinESMExports();
        const before = watched.size;
        const directories = [...watched.values()];
        assert.ok(before > 0, 'the real startup installed directory watchers');
        if (${close}) await Promise.all([...watched.keys()].map(async watcher => {
          const closed = once(watcher, 'close');
          watcher.close();
          await closed;
        }));
        if (${close}) assert.equal(watched.size, 0);
        const receipt = process.env.CINDY_COMPANION_TEST_STDIO_PROBE;
        await writeFile(receipt + '.watchers', JSON.stringify({ before, after: watched.size, directories }));
        await writeFile(receipt + '.checkpoint', ${JSON.stringify(name)});
`;
      const copy = path.join(path.dirname(fixture), '.companion-ci-' + process.pid + '-' + name + '.mjs');
      writeFileSync(copy, replace(observed, marker, cleanup + marker), { flag: 'wx' });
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
