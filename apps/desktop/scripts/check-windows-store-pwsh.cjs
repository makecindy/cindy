// #14747, manual Windows integration. Use a Store-only installation with the
// user pwsh alias enabled and Windows PowerShell on PATH. Run from apps/desktop:
//   node scripts/check-windows-store-pwsh.cjs
//   pnpm exec electron scripts/check-windows-store-pwsh.cjs
// The second invocation exercises Electron main without ELECTRON_RUN_AS_NODE.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function observe(probe) {
  try {
    return probe();
  } catch (error) {
    return error.code ?? 'error';
  }
}

function check() {
  assert.equal(process.platform, 'win32', 'Requires a Windows Store PowerShell installation');
  assert.ok(process.env.LOCALAPPDATA, 'LOCALAPPDATA is missing');
  const dir = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps');
  const alias = path.join(dir, 'pwsh.exe');
  const target = observe(() => fs.readlinkSync(alias));
  console.log({
    node: process.versions.node, electron: process.versions.electron, uv: process.versions.uv,
    aliasDirOnPath: (process.env.PATH ?? '').split(';').some(entry => path.relative(dir, entry) === ''),
    aliasIsFile: observe(() => fs.statSync(alias).isFile()),
    aliasIsLink: observe(() => fs.lstatSync(alias).isSymbolicLink()),
    readlink: path.isAbsolute(target) ? 'ok' : target,
    targetIsFile: path.isAbsolute(target) && observe(() => fs.statSync(target).isFile()),
  });

  require('tsx/cjs');
  const { probeAvailableShells, resolveShellForCreate } = require('../src/main/terminal/shellResolver.ts');
  const listed = probeAvailableShells().find(shell => shell.id === 'pwsh');
  assert.ok(listed, 'Store PowerShell is missing from the settings choices');
  assert.equal(path.relative(alias, listed.command), '');
  assert.equal(listed.isAutoDetectTarget, false);
  assert.equal(path.relative(alias, resolveShellForCreate('pwsh').command), '');
  assert.equal(resolveShellForCreate('auto').id, 'powershell');
}

try {
  check();
  console.log('Store PowerShell selection passed');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (process.type === 'browser') require('electron').app.exit(process.exitCode ?? 0);
}
