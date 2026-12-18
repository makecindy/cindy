import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureDevPosixResidentOwner } from './ensure-dev-posix-owner.mjs';

test('packaged and Windows layouts do not build a development helper', () => {
  assert.doesNotThrow(() => ensureDevPosixResidentOwner({ packaged: true, posixResidentOwner: '/missing' }));
  if (process.platform === 'win32') {
    assert.doesNotThrow(() => ensureDevPosixResidentOwner({ packaged: false, posixResidentOwner: null }));
  } else {
    assert.throws(() => ensureDevPosixResidentOwner({ packaged: false, posixResidentOwner: null }), /absolute/);
    assert.throws(() => ensureDevPosixResidentOwner({ packaged: false, posixResidentOwner: 'relative' }), /absolute/);
  }
});

test('skips a source layout without the native build inputs', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-host-owner-sources-'));
  try {
    const executable = path.join(root, 'native', 'posix-resident-owner', 'dist', `${process.platform}-${process.arch}`, 'cindy-resident-owner');
    assert.doesNotThrow(() => ensureDevPosixResidentOwner({ packaged: false, posixResidentOwner: executable }));
    assert.equal(existsSync(executable), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('builds a missing helper from another cwd and fails closed without a compiler', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-host-owner-'));
  try {
    const source = fileURLToPath(new URL('../../desktop/native/posix-resident-owner/', import.meta.url));
    const directory = path.join(root, 'native', 'posix-resident-owner');
    mkdirSync(directory, { recursive: true });
    for (const file of ['main.c', 'build.mjs', 'build-target.mjs']) cpSync(path.join(source, file), path.join(directory, file), { recursive: true });
    const executable = path.join(directory, 'dist', `${process.platform}-${process.arch}`, 'cindy-resident-owner');
    const entry = pathToFileURL(fileURLToPath(new URL('./ensure-dev-posix-owner.mjs', import.meta.url))).href;
    const script = `import { ensureDevPosixResidentOwner } from ${JSON.stringify(entry)}; ensureDevPosixResidentOwner({ packaged: false, posixResidentOwner: ${JSON.stringify(executable)} });`;
    const run = env => spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env, encoding: 'utf8' });
    const failed = run({ ...process.env, PATH: path.join(root, 'missing') });
    assert.notEqual(failed.status, 0);
    assert.equal(existsSync(executable), false);
    const built = run(process.env);
    assert.equal(built.status, 0, built.stderr);
    assert.equal(existsSync(executable), true);
    const resident = spawn(executable, ['exit 7'], {
      cwd: root, detached: true, timeout: 10000, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    });
    let status = '';
    resident.stdio[4].setEncoding('utf8').on('data', chunk => {
      status += chunk;
      if (status === 'R\n') resident.stdio[3].write('0\n');
    });
    const [, signal] = await once(resident, 'close');
    assert.equal(signal, 'SIGKILL');
    assert.equal(status, 'R\nE7\n');
    const cached = run({ ...process.env, PATH: path.join(root, 'missing') });
    assert.equal(cached.status, 0, cached.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
