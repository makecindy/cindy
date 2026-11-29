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
      const result = { name, pid: child.pid, exit, timedOut, stages, reached, error, elapsedMs: Date.now() - started };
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
    const start = '      await start.prepareStartOptions(opts.id, opts);';
    const started = '      await companionStart.started(opts.id);';
    const dispatch = '  changed([hint]);\n  await until(() => sourceReads > 0,';
    const afterAccept = "  await until(() => sent.length === 1, 'accepted companion work did not start a Host turn');";
    const afterStart = '  const live = maker.getSession(canonical);';
    const closeStart = text => replace(text, '  const createSession = maker.createSession;',
      '  const closeSession = maker.closeSession;\n'
      + '  maker.closeSession = async id => {\n'
      + '    const options = maker.getSession(id)?.options;\n'
      + '    await closeSession(id);\n'
      + '    await start.onClose(id, options);\n'
      + '  };\n  const createSession = maker.createSession;');
    const stages = [
      ['queue-without-start', afterAccept, replace(source, dispatch,
        "  await input.setInteractionLock(canonical, 'prefix-probe', true);\n" + dispatch)],
      ['normal-start', afterStart, source],
      ['dispatch-with-fake-start', afterStart, replace(replace(source, start, ''), started, '')],
      ['start-with-close-hook', afterStart, closeStart(source)],
    ];
    const probes = stages.map(([name, marker, text]) => {
      const copy = path.join(path.dirname(fixture), '.companion-ci-' + process.pid + '-' + name + '.mjs');
      const checkpoint = "  await writeFile(process.env.CINDY_COMPANION_TEST_STDIO_PROBE + '.checkpoint', "
        + JSON.stringify(name) + ");\n  return;\n  ";
      writeFileSync(copy, replace(text, '\n' + marker, '\n' + checkpoint + marker.trimStart()), { flag: 'wx' });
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
