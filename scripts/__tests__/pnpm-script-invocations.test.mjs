import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePersonalBuildPnpmInvocation } from '../personal-build.mjs';
import { resolvePnpmInvocation, usablePnpmExecPath } from '../shared/pnpm-invocation.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const UPDATED_SCRIPTS = [
  'scripts/check-agent-net-native.mjs',
  'scripts/personal-build.mjs',
  'scripts/peer-transfer-acceptance.mjs',
  'apps/cindy-headless/scripts/package-upload.mjs',
  'apps/desktop/scripts/streaming-smoothness.e2e.mjs',
  'apps/mobile/scripts/native-e2e-doctor.mjs',
  'apps/mobile/scripts/local-device-link-smoke.mjs',
  'apps/mobile/scripts/expo-web-smoke.mjs',
];

test('resolvePersonalBuildPnpmInvocation supports WinGet pnpm.exe, Corepack pnpm.cmd, and PATH fallback on Windows', () => {
  const winget = resolvePersonalBuildPnpmInvocation(['--version'], {
    platform: 'win32',
    npmExecPath: 'C:/Users/user/AppData/Local/Microsoft/WinGet/Packages/pnpm.pnpm/pnpm.exe',
  });
  assert.deepEqual(winget, {
    command: 'C:/Users/user/AppData/Local/Microsoft/WinGet/Packages/pnpm.pnpm/pnpm.exe',
    args: ['--version'],
    shell: false,
  });

  const corepack = resolvePersonalBuildPnpmInvocation(['--version'], {
    platform: 'win32',
    npmExecPath: 'C:/Program Files/nodejs/pnpm.cmd',
    comSpec: 'C:/Windows/System32/cmd.exe',
  });
  assert.equal(corepack.command, 'C:/Windows/System32/cmd.exe');
  assert.equal(corepack.shell, false);
  assert.equal(corepack.windowsVerbatimArguments, true);
  assert.equal(corepack.env?.CINDY_PNPM_CMD_ARG_0, 'C:/Program Files/nodejs/pnpm.cmd');
  assert.equal(corepack.env?.CINDY_PNPM_CMD_ARG_1, '--version');

  const pathFallback = resolvePersonalBuildPnpmInvocation(['--version'], {
    platform: 'win32',
    npmExecPath: undefined,
    comSpec: 'C:/Windows/System32/cmd.exe',
  });
  assert.equal(pathFallback.command, 'C:/Windows/System32/cmd.exe');
  assert.equal(pathFallback.shell, false);
  assert.equal(pathFallback.windowsVerbatimArguments, true);
  assert.equal(pathFallback.env?.CINDY_PNPM_CMD_ARG_0, 'pnpm');
  assert.equal(pathFallback.env?.CINDY_PNPM_CMD_ARG_1, '--version');
});

test('all migrated scripts use resolvePnpmInvocation without hardcoding pnpm.cmd', () => {
  for (const relative of UPDATED_SCRIPTS) {
    const filePath = path.join(repoRoot, relative);
    const source = fs.readFileSync(filePath, 'utf8');
    assert.doesNotMatch(source, /['"]pnpm\.cmd['"]/, `${relative} still hardcodes pnpm.cmd`);
    assert.match(source, /\bresolvePnpmInvocation\b/, `${relative} does not use resolvePnpmInvocation`);
    const syntax = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, `${relative} failed syntax check: ${syntax.stderr}`);
  }
});

test('resolvePnpmInvocation executes pnpm --version in the current environment', () => {
  const invocation = resolvePnpmInvocation(['--version'], {
    npmExecPath: usablePnpmExecPath(process.env.npm_execpath, fs.existsSync),
  });
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: invocation.env ? { ...process.env, ...invocation.env } : process.env,
    shell: invocation.shell,
    ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/);
});
