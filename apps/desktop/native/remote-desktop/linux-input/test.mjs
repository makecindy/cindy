import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('GNOME paste tries Ctrl+Shift+Insert before Shift+Insert and fails when unread', () => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-gnome-paste-test-'));
  try {
    const stubDir = path.join(output, 'gio');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.writeFileSync(path.join(stubDir, 'gio.h'), '');
    fs.writeFileSync(path.join(stubDir, 'gunixfdlist.h'), '');
    const binary = path.join(output, 'gnome-paste-test');
    const sourceDir = path.dirname(fileURLToPath(import.meta.url));
    const compile = spawnSync(process.env.CC || 'cc', [
      '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2',
      '-I', output, '-I', sourceDir,
      path.join(sourceDir, 'gnome-paste-test.c'), '-o', binary,
    ], { encoding: 'utf8', timeout: 10000 });
    assert.equal(compile.status, 0, compile.stderr);
    const result = spawnSync(binary, [], { encoding: 'utf8', timeout: 3000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^PASS:/);
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test('X11 text waits for client consumption before reusing its mapping', () => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-x11-text-test-'));
  try {
    const binary = path.join(output, 'text-test');
    const compile = spawnSync(process.env.CC || 'cc', [
      '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2',
      fileURLToPath(new URL('./x11-text-test.c', import.meta.url)), '-o', binary,
    ], { encoding: 'utf8', timeout: 10000 });
    assert.equal(compile.status, 0, compile.stderr);
    const result = spawnSync(binary, [], { encoding: 'utf8', timeout: 3000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^PASS:/);
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test('native input rejects invalid batches before applying any event', () => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-input-test-'));
  try {
    const build = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./build.mjs', import.meta.url)), output],
      { encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(build.status, 0, build.stderr);
    const run = (input) =>
      spawnSync(path.join(output, 'cindy-linux-desktop-input'), ['--validate'], {
        input,
        encoding: 'utf8',
        timeout: 8000,
      });
    const codes = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ']
      .map((c) => 'Key' + c)
      .concat(
        [...'0123456789'].map((c) => 'Digit' + c),
        Array.from({ length: 12 }, (_, i) => 'F' + (i + 1)),
        [
          'Enter',
          'Escape',
          'Tab',
          'Space',
          'Backspace',
          'Delete',
          'Insert',
          'Home',
          'End',
          'PageUp',
          'PageDown',
          'ArrowUp',
          'ArrowDown',
          'ArrowLeft',
          'ArrowRight',
          'CapsLock',
          'ShiftLeft',
          'ShiftRight',
          'ControlLeft',
          'ControlRight',
          'AltLeft',
          'AltRight',
          'MetaLeft',
          'MetaRight',
          'Minus',
          'Equal',
          'BracketLeft',
          'BracketRight',
          'Backslash',
          'Semicolon',
          'Quote',
          'Backquote',
          'Comma',
          'Period',
          'Slash',
        ],
      );
    const accepted = run(
      JSON.stringify([
        ...codes.map((code) => ({ kind: 'key', code, down: true })),
        { kind: 'move', x: 0.25, y: 0.75 },
        { kind: 'button', button: 2, down: true, x: 0, y: 1 },
        { kind: 'scroll', dx: -2000, dy: 2000 },
        { kind: 'text', text: '中文🙂\n' },
        { kind: 'release' },
      ]) + '\n[]\n',
    );
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.stdout, 'ready\nok\nok\n');
    for (const events of [
      [{ kind: 'move', x: -1, y: 0 }],
      [{ kind: 'key', code: 'Unknown', down: true }],
      [{ kind: 'key', code: 'KeyA', down: 'true' }],
      [{ kind: 'button', button: 1.5, down: true, x: 0, y: 0 }],
      [{ kind: 'scroll', dx: 0, dy: 2001 }],
      [{ kind: 'text', text: 'x'.repeat(4097) }],
      [{ kind: 'text', text: 'embedded\0null' }],
      Array(257).fill({ kind: 'release' }),
    ]) {
      const result = run(JSON.stringify([{ kind: 'release' }, ...events]) + '\n');
      assert.equal(result.status, 2);
      assert.equal(result.stdout, 'ready\n');
    }
    for (const input of [
      '[] trailing\n',
      '[',
      'x'.repeat(32768),
      Buffer.from([91, 34, 255, 34, 93, 10]),
    ]) {
      const result = run(input);
      assert.notEqual(result.stdout, 'ready\nok\n');
    }
    const flags = spawnSync('pkg-config', [
      '--cflags', '--libs',
      'wayland-client', 'xkbcommon', 'json-c', 'x11', 'xtst', 'gio-unix-2.0',
    ], { encoding: 'utf8', timeout: 10000 });
    if (flags.status === 0) {
      const binary = path.join(output, 'portal-input-test');
      const compile = spawnSync(process.env.CC || 'cc', [
        '-std=c11', '-Wall', '-Wextra', '-Werror', '-Wno-unused-parameter', '-O1',
        '-fsanitize=address,undefined',
        '-DCINDY_GNOME', '-I', output,
        fileURLToPath(new URL('./portal-input-test.c', import.meta.url)),
        ...['virtual-keyboard-unstable-v1', 'wlr-virtual-pointer-unstable-v1', 'ext-data-control-v1']
          .map((name) => path.join(output, name + '.c')),
        ...flags.stdout.trim().split(/\s+/), '-lm', '-o', binary,
      ], { encoding: 'utf8', timeout: 30000 });
      assert.equal(compile.status, 0, compile.stderr);
      const portal = spawnSync(binary, [], {
        encoding: 'utf8',
        timeout: 8000,
        env: { ...process.env, ASAN_OPTIONS: 'detect_leaks=0' },
      });
      assert.equal(portal.status, 0, portal.stdout + portal.stderr);
      assert.match(portal.stdout, /^PASS:/);
    }
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
});
