import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, promises as fs } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { prepareCodexDesktopInputRules } from '../codexDesktopInputRules.js';

const bundledCodex = path.resolve(__dirname, '../../../../../codex-package-bin',
  process.platform + '-' + process.arch, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');

let scratch: string | undefined;
afterEach(async () => {
  if (scratch) await fs.rm(scratch, { recursive: true, force: true });
});

describe.skipIf(!existsSync(bundledCodex))('native Codex desktop input rules', () => {
  it('rejects direct driver calls while preserving version, status and search', async () => {
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-codex-rules-e2e-'));
    const runtimeHome = path.join(scratch, 'codex-home');
    await prepareCodexDesktopInputRules(runtimeHome, runtimeHome);
    const rules = path.join(runtimeHome, 'rules', 'cindy-computer-use.rules');
    const check = (...argv: string[]) => JSON.parse(execFileSync(bundledCodex, [
      'execpolicy', 'check', '--rules', rules, '--resolve-host-executables', '--', ...argv,
    ], { encoding: 'utf8' }));
    expect(check('cua-driver', 'call', 'run_steps').decision).toBe('forbidden');
    for (const program of ['/Applications/CuaDriver.app/Contents/MacOS/cua-driver', path.join(os.homedir(), '.local', 'bin', 'cua-driver')]) {
      expect(check(program, 'click').decision).toBe('forbidden');
    }
    for (const argv of [
      ['cua-driver', 'run-script'], ['cua-driver', 'kill_app'], ['cua-driver', 'clipboard_read'], ['cua-driver', 'hotkey'],
      ['cua-driver', 'permissions', 'vnc', 'click'], ['cua-driver', 'skills', 'install'], ['cua-driver', 'update', '--apply'],
      ['cua-driver', 'connect'], ['cliclick', 'c:10,20'], ['xdotool', 'key', 'Return'],
    ]) {
      expect(check(...argv).decision).toBe('forbidden');
    }
    for (const argv of [
      ['cua-driver', '--version'], ['cua-driver', 'status'], ['cua-driver', 'permissions', 'status'],
      ['cua-driver', 'skills', 'status'], ['cua-driver', 'update'], ['xdotool', 'getactivewindow'], ['rg', 'cua-driver call'],
    ]) {
      expect(check(...argv).matchedRules).toEqual([]);
    }
  });
});
