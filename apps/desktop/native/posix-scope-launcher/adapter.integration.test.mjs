import assert from 'node:assert/strict';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
const adapter = process.env.CINDY_SCOPE_ADAPTER ?? new URL('../../src/main/scheduler-host/posix-scoped-process.ts', import.meta.url).href;
const { spawnPosixScopedProcess } = await import(adapter);

const launcher = fileURLToPath(new URL(`./dist/${process.platform}-${process.arch}/cindy-posix-scope-launcher`, import.meta.url));
const start = command => spawnPosixScopedProcess({ file: '/bin/sh', args: ['-c', command], launcher });
const stop = handle => new Promise(resolve => handle.terminate(resolve));

test('root exit and output closure do not release the owned group before cleanup', { timeout: 8000 }, async () => {
  const handle = start('printf ready; sleep 60 & exit 0');
  const exit = once(handle.child, 'exit');
  const output = [];
  handle.child.stdout.on('data', chunk => output.push(chunk));
  assert.deepEqual(await exit, [0, null]);
  assert.equal(Buffer.concat(output).toString(), 'ready');
  assert.equal(handle.scopeEmpty(), false);
  assert.equal(await stop(handle), true);
  assert.equal(handle.scopeEmpty(), true);
});

test('keeps a live descendant running and releases naturally when its group empties', { timeout: 8000 }, async () => {
  const handle = spawnPosixScopedProcess({ file: '/bin/sh', args: ['-c', 'sleep 0.4 </dev/null >/dev/null 2>&1 & exit 0'], launcher });
  handle.child.stdout.resume();
  handle.child.stderr.resume();
  assert.deepEqual(await once(handle.child, 'exit'), [0, null]);
  assert.equal(handle.scopeEmpty(), false);
  const deadline = Date.now() + 5000;
  while (!handle.scopeEmpty() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(handle.scopeEmpty(), true);
});

test('reports the actual exec error and releases the failed scope', { timeout: 8000 }, async () => {
  const handle = spawnPosixScopedProcess({ file: '/cindy-missing-executable', args: [], launcher });
  handle.child.stdout.resume();
  handle.child.stderr.resume();
  const [error] = await once(handle.child, 'error');
  assert.equal(error.code, 'ENOENT');
  assert.equal(await stop(handle), true);
});

test('redirects output directly to the provided log descriptor', { timeout: 8000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cindy-scoped-log-'));
  const file = join(dir, 'log');
  const fd = openSync(file, 'w');
  try {
    const handle = spawnPosixScopedProcess({ file: '/bin/sh', args: ['-c', 'printf stdout; printf stderr >&2'], launcher,
      stdio: ['ignore', fd, fd] });
    assert.equal(handle.child.stdin, null);
    assert.equal(handle.child.stdout, null);
    assert.equal(handle.child.stderr, null);
    assert.deepEqual(await once(handle.child, 'exit'), [0, null]);
    assert.equal(handle.scopeEmpty(), true);
    assert.equal(await stop(handle), true);
    assert.equal(readFileSync(file, 'utf8'), 'stdoutstderr');
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelling a running root reports an unknown result and confirms group disappearance', { timeout: 8000 }, async () => {
  const handle = start('printf ready; exec /bin/sleep 60');
  const exit = once(handle.child, 'exit');
  const [data] = await once(handle.child.stdout, 'data');
  assert.equal(data.toString(), 'ready');
  assert.equal(await stop(handle), true);
  assert.deepEqual(await exit, [null, null]);
  assert.equal(handle.scopeEmpty(), true);
});
