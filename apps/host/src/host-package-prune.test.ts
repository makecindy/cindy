import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  pruneHostPackagedRuntime,
  pruneNodeModulesRuntimeJunk,
  shouldSkipHostRuntimeDependency,
} from '../scripts/host-package-prune.ts';
import { writeChecksums } from '../scripts/host-package-release.ts';

function writeFixtureFiles(root: string, entries: readonly (readonly string[])[]): void {
  for (const parts of entries) {
    const filePath = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `fixture:${parts.join('/')}`);
  }
}

async function createStagingFixture(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'host-package-prune-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  writeFixtureFiles(root, [
    ['node_modules', 'node-pty', 'package.json'],
    ['node_modules', 'node-pty', 'lib', 'index.js'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty.node'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty.pdb'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty_console_list.node'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty_console_list.pdb'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty', 'conpty.dll'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty', 'OpenConsole.exe'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty.node'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty_console_list.node'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty', 'conpty.dll'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty', 'OpenConsole.exe'],
    ['node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'pty.node'],
    ['node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper'],
    ['node_modules', 'node-pty', 'prebuilds', 'darwin-x64', 'pty.node'],
    ['node_modules', 'node-pty', 'prebuilds', 'darwin-x64', 'spawn-helper'],
    ['node_modules', 'node-pty', 'prebuilds', 'linux-arm64', 'pty.node'],
    ['node_modules', 'node-pty', 'prebuilds', 'linux-x64', 'pty.node'],
    ['node_modules', 'node-pty', 'third_party', 'conpty', '1.23.251008001', 'win10-arm64', 'conpty.dll'],
    ['node_modules', 'node-pty', 'third_party', 'conpty', '1.23.251008001', 'win10-arm64', 'OpenConsole.exe'],
    ['node_modules', 'node-pty', 'third_party', 'conpty', '1.23.251008001', 'win10-x64', 'conpty.dll'],
    ['node_modules', 'node-pty', 'third_party', 'conpty', '1.23.251008001', 'win10-x64', 'OpenConsole.exe'],
    ['node_modules', 'node-pty', 'build', 'Release', 'conpty', 'conpty.dll'],
    ['node_modules', 'node-pty', 'build', 'Release', 'conpty', 'OpenConsole.exe'],
    ['node_modules', 'node-pty', 'build', 'Release', 'pty.node'],
    ['node_modules', 'node-pty', 'build', 'Release', 'pty.pdb'],
    ['node_modules', 'ssh2', 'package.json'],
    ['node_modules', 'ssh2', 'lib', 'index.js'],
    ['node_modules', 'ssh2', 'util', 'pagent.exe'],
    ['node_modules', 'better-sqlite3', 'package.json'],
    ['node_modules', 'better-sqlite3', 'deps', 'sqlite3', 'sqlite3.c'],
    ['node_modules', 'better-sqlite3', 'src', 'better_sqlite3.cpp'],
    ['node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'],
    ['node_modules', 'better-sqlite3', 'build', 'Release', 'test_extension.node'],
    ['node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.pdb'],
    ['node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.lib'],
  ]);
  return root;
}

test('shouldSkipHostRuntimeDependency skips only optional claude-agent-sdk platform binary packages', () => {
  const skippedOptionalBinaries = [
    '@anthropic-ai/claude-agent-sdk-win32-arm64',
    '@anthropic-ai/claude-agent-sdk-win32-x64',
    '@anthropic-ai/claude-agent-sdk-darwin-arm64',
    '@anthropic-ai/claude-agent-sdk-darwin-x64',
    '@anthropic-ai/claude-agent-sdk-linux-x64',
    '@anthropic-ai/claude-agent-sdk-linux-x64-musl',
    '@anthropic-ai/claude-agent-sdk-linux-arm64',
    '@anthropic-ai/claude-agent-sdk-linux-arm64-musl',
  ];
  for (const name of skippedOptionalBinaries) {
    assert.equal(shouldSkipHostRuntimeDependency(name, { isOptional: true }), true, name);
    assert.equal(shouldSkipHostRuntimeDependency(name, { isOptional: false }), false, name);
    assert.equal(shouldSkipHostRuntimeDependency(name), false, name);
  }

  const keptPackages = [
    '@anthropic-ai/claude-agent-sdk',
    '@img/sharp-win32-arm64',
    '@img/sharp-win32-x64',
    '@img/sharp-darwin-arm64',
    '@img/sharp-libvips-linux-x64',
    '@koromix/koffi-win32-arm64',
    '@koromix/koffi-win32-x64',
    'node-pty',
    'better-sqlite3',
    'ssh2',
  ];
  for (const name of keptPackages) {
    assert.equal(shouldSkipHostRuntimeDependency(name, { isOptional: true }), false, name);
    assert.equal(shouldSkipHostRuntimeDependency(name, { isOptional: false }), false, name);
  }
});

test('pruneHostPackagedRuntime prunes cross-arch node-pty, pdb, pagent.exe, and sqlite build leftovers for win32-arm64', async t => {
  const staging = await createStagingFixture(t);
  const result = pruneHostPackagedRuntime(staging, { platform: 'win32', arch: 'arm64' });
  assert.equal(
    result.nodePtyNativePath,
    path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty.node'),
  );

  for (const kept of [
    ['node_modules', 'node-pty', 'package.json'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty.node'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty_console_list.node'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty', 'conpty.dll'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty', 'OpenConsole.exe'],
    ['node_modules', 'ssh2', 'package.json'],
    ['node_modules', 'ssh2', 'lib', 'index.js'],
    ['node_modules', 'better-sqlite3', 'package.json'],
    ['node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'],
  ]) {
    assert.equal(fs.existsSync(path.join(staging, ...kept)), true, `kept: ${kept.join('/')}`);
  }

  for (const removed of [
    ['node_modules', 'node-pty', 'prebuilds', 'win32-x64'],
    ['node_modules', 'node-pty', 'prebuilds', 'darwin-arm64'],
    ['node_modules', 'node-pty', 'prebuilds', 'darwin-x64'],
    ['node_modules', 'node-pty', 'prebuilds', 'linux-arm64'],
    ['node_modules', 'node-pty', 'prebuilds', 'linux-x64'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty.pdb'],
    ['node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty_console_list.pdb'],
    ['node_modules', 'node-pty', 'third_party'],
    ['node_modules', 'node-pty', 'build'],
    ['node_modules', 'ssh2', 'util', 'pagent.exe'],
    ['node_modules', 'better-sqlite3', 'deps'],
    ['node_modules', 'better-sqlite3', 'src'],
    ['node_modules', 'better-sqlite3', 'build', 'Release', 'test_extension.node'],
    ['node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.pdb'],
    ['node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.lib'],
  ]) {
    assert.equal(fs.existsSync(path.join(staging, ...removed)), false, `removed: ${removed.join('/')}`);
  }
});

test('pruneHostPackagedRuntime keeps only win32-x64 prebuilds on win32-x64', async t => {
  const staging = await createStagingFixture(t);
  const result = pruneHostPackagedRuntime(staging, { platform: 'win32', arch: 'x64' });
  assert.equal(
    result.nodePtyNativePath,
    path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty.node'),
  );
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty', 'OpenConsole.exe')), true);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty.pdb')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'win32-arm64')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'linux-x64')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'third_party')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'ssh2', 'util', 'pagent.exe')), false);
});

test('pruneHostPackagedRuntime keeps only darwin-arm64 prebuilds on darwin-arm64', async t => {
  const staging = await createStagingFixture(t);
  const result = pruneHostPackagedRuntime(staging, { platform: 'darwin', arch: 'arm64' });
  const darwinDir = path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64');
  assert.equal(result.nodePtyNativePath, path.join(darwinDir, 'pty.node'));
  assert.equal(fs.existsSync(path.join(darwinDir, 'pty.node')), true);
  assert.equal(fs.existsSync(path.join(darwinDir, 'spawn-helper')), true);
  if (process.platform !== 'win32') {
    assert.notEqual(fs.statSync(path.join(darwinDir, 'spawn-helper')).mode & 0o111, 0);
  }
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'darwin-x64')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'win32-arm64')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'win32-x64')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'linux-arm64')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'prebuilds', 'linux-x64')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'third_party')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'node-pty', 'build')), false);
  assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'ssh2', 'util', 'pagent.exe')), false);
});

function loadedNodePtyAddon(staging: string, platform: string, arch: string): string | undefined {
  const packageDir = path.join(staging, 'node_modules', 'node-pty');
  return ['build/Release', 'build/Debug', `prebuilds/${platform}-${arch}`]
    .map(dir => path.join(packageDir, ...dir.split('/'), 'pty.node'))
    .find(file => fs.existsSync(file));
}

for (const [arch, otherArch] of [['x64', 'arm64'], ['arm64', 'x64']] as const) {
  test(`pruneHostPackagedRuntime keeps only the bundled linux-${arch} prebuild and drops stale build output`, async t => {
    const staging = await createStagingFixture(t);
    writeFixtureFiles(staging, [
      ['node_modules', 'node-pty', 'build', 'Release', 'spawn-helper'],
      ['node_modules', 'node-pty', 'build', 'Debug', 'pty.node'],
    ]);
    const nodePtyDir = path.join(staging, 'node_modules', 'node-pty');
    const prebuild = path.join(nodePtyDir, 'prebuilds', `linux-${arch}`, 'pty.node');
    const result = pruneHostPackagedRuntime(staging, { platform: 'linux', arch });
    assert.equal(result.nodePtyNativePath, prebuild);
    assert.equal(loadedNodePtyAddon(staging, 'linux', arch), prebuild);
    assert.equal(fs.readFileSync(prebuild, 'utf8'), `fixture:node_modules/node-pty/prebuilds/linux-${arch}/pty.node`);
    assert.deepEqual(fs.readdirSync(path.join(nodePtyDir, 'prebuilds')), [`linux-${arch}`]);
    assert.equal(fs.existsSync(path.join(nodePtyDir, 'prebuilds', `linux-${otherArch}`)), false);
    assert.equal(fs.existsSync(path.join(nodePtyDir, 'build')), false);
    assert.equal(fs.existsSync(path.join(nodePtyDir, 'third_party')), false);
    assert.equal(fs.existsSync(path.join(staging, 'node_modules', 'ssh2', 'util', 'pagent.exe')), false);
  });
}

test('pruneHostPackagedRuntime rejects a missing or empty linux prebuild even when stale build output exists', async t => {
  const missing = await createStagingFixture(t);
  fs.rmSync(path.join(missing, 'node_modules', 'node-pty', 'prebuilds', 'linux-x64'), { recursive: true });
  assert.throws(
    () => pruneHostPackagedRuntime(missing, { platform: 'linux', arch: 'x64' }),
    /node-pty native addon for linux-x64 is missing or empty: .*prebuilds[\\/]linux-x64[\\/]pty\.node/,
  );

  const empty = await createStagingFixture(t);
  fs.writeFileSync(path.join(empty, 'node_modules', 'node-pty', 'prebuilds', 'linux-arm64', 'pty.node'), '');
  assert.throws(
    () => pruneHostPackagedRuntime(empty, { platform: 'linux', arch: 'arm64' }),
    /node-pty native addon for linux-arm64 is missing or empty: .*prebuilds[\\/]linux-arm64[\\/]pty\.node/,
  );

  const unsupported = await createStagingFixture(t);
  assert.throws(
    () => pruneHostPackagedRuntime(unsupported, { platform: 'linux', arch: 'riscv64' }),
    /node-pty native addon for linux-riscv64 is missing or empty/,
  );
});

test('pruneHostPackagedRuntime throws when required node-pty binaries are missing or empty', async t => {
  const missingWinArm64 = await createStagingFixture(t);
  fs.rmSync(path.join(missingWinArm64, 'node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty', 'OpenConsole.exe'));
  assert.throws(
    () => pruneHostPackagedRuntime(missingWinArm64, { platform: 'win32', arch: 'arm64' }),
    /node-pty prebuild for win32-arm64 is incomplete.*OpenConsole\.exe/,
  );

  const emptyWinArm64 = await createStagingFixture(t);
  fs.writeFileSync(path.join(emptyWinArm64, 'node_modules', 'node-pty', 'prebuilds', 'win32-arm64', 'conpty.node'), '');
  assert.throws(
    () => pruneHostPackagedRuntime(emptyWinArm64, { platform: 'win32', arch: 'arm64' }),
    /node-pty prebuild for win32-arm64 is incomplete.*conpty\.node/,
  );

  const missingWinX64 = await createStagingFixture(t);
  fs.rmSync(path.join(missingWinX64, 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'conpty_console_list.node'));
  assert.throws(
    () => pruneHostPackagedRuntime(missingWinX64, { platform: 'win32', arch: 'x64' }),
    /node-pty prebuild for win32-x64 is incomplete.*conpty_console_list\.node/,
  );

  const missingDarwin = await createStagingFixture(t);
  fs.rmSync(path.join(missingDarwin, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper'));
  assert.throws(
    () => pruneHostPackagedRuntime(missingDarwin, { platform: 'darwin', arch: 'arm64' }),
    /node-pty prebuild for darwin-arm64 is incomplete.*spawn-helper/,
  );

});

test('pruneNodeModulesRuntimeJunk removes maps, declarations, tests, and docs while keeping licenses and runtime assets', async t => {
  const staging = await createStagingFixture(t);
  writeFixtureFiles(staging, [
    ['node_modules', 'sample-pkg', 'package.json'],
    ['node_modules', 'sample-pkg', 'dist', 'index.js'],
    ['node_modules', 'sample-pkg', 'dist', 'index.js.map'],
    ['node_modules', 'sample-pkg', 'dist', 'index.mjs'],
    ['node_modules', 'sample-pkg', 'dist', 'index.mjs.map'],
    ['node_modules', 'sample-pkg', 'dist', 'index.cjs'],
    ['node_modules', 'sample-pkg', 'dist', 'index.cjs.map'],
    ['node_modules', 'sample-pkg', 'dist', 'styles.css.map'],
    ['node_modules', 'sample-pkg', 'dist', 'bundle.min.map'],
    ['node_modules', 'sample-pkg', 'dist', 'index.d.ts'],
    ['node_modules', 'sample-pkg', 'dist', 'index.d.ts.map'],
    ['node_modules', 'sample-pkg', 'dist', 'index.d.mts'],
    ['node_modules', 'sample-pkg', 'dist', 'index.d.cts'],
    ['node_modules', 'sample-pkg', 'dist', 'tsconfig.tsbuildinfo'],
    ['node_modules', 'sample-pkg', 'dist', 'index.spec.js'],
    ['node_modules', 'sample-pkg', 'dist', 'helper.test.mjs'],
    ['node_modules', 'sample-pkg', 'types', 'only-types.d.ts'],
    ['node_modules', 'sample-pkg', 'test', 'unit.js'],
    ['node_modules', 'sample-pkg', 'tests', 'integration.js'],
    ['node_modules', 'sample-pkg', '__tests__', 'snap.js'],
    ['node_modules', 'sample-pkg', 'examples', 'demo.js'],
    ['node_modules', 'sample-pkg', 'docs', 'guide.md'],
    ['node_modules', 'sample-pkg', 'docs', 'LICENSE.md'],
    ['node_modules', 'sample-pkg', '.github', 'workflows', 'ci.yml'],
    ['node_modules', 'sample-pkg', 'README.md'],
    ['node_modules', 'sample-pkg', 'README_zh.md'],
    ['node_modules', 'sample-pkg', 'CHANGELOG.md'],
    ['node_modules', 'sample-pkg', 'HISTORY.md'],
    ['node_modules', 'sample-pkg', 'CONTRIBUTING.md'],
    ['node_modules', 'sample-pkg', 'SECURITY.md'],
    ['node_modules', 'sample-pkg', 'LICENSE'],
    ['node_modules', 'sample-pkg', 'LICENCE.txt'],
    ['node_modules', 'sample-pkg', 'NOTICE'],
    ['node_modules', 'sample-pkg', 'COPYING'],
    ['node_modules', 'sample-pkg', 'PATENTS'],
    ['node_modules', 'sample-pkg', 'AUTHORS.md'],
    ['node_modules', 'sample-pkg', 'THIRD_PARTY_LICENSE.md'],
    ['node_modules', 'sample-pkg', 'LICENSE_PDFJS_OPENJPEG'],
    ['node_modules', 'sample-pkg', 'dist', 'utilsBundle.js.LICENSE'],
    ['node_modules', 'sample-pkg', 'lib', 'history.js'],
    ['node_modules', 'sample-pkg', 'assets', 'lookup.map'],
    ['node_modules', 'sample-pkg', 'assets', 'core.wasm'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'package.json'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'index.js'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'index.js.map'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'index.d.ts'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'test', 'nested.js'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'README.md'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'LICENSE.md'],
    ['node_modules', 'exceljs', 'package.json'],
    ['node_modules', 'exceljs', 'LICENSE'],
    ['node_modules', 'exceljs', 'lib', 'doc', 'workbook.js'],
    ['node_modules', 'exceljs', 'README_zh.md'],
    ['node_modules', '@standard-schema', 'spec', 'package.json'],
    ['node_modules', '@standard-schema', 'spec', 'dist', 'index.js'],
    ['node_modules', '@standard-schema', 'spec', 'dist', 'index.d.ts'],
    ['node_modules', '@standard-schema', 'spec', 'LICENSE'],
    ['node_modules', '@standard-schema', 'spec', 'README.md'],
    ['node_modules', 'playwright-core', 'package.json'],
    ['node_modules', 'playwright-core', 'lib', 'tools', 'skills', 'playwright-cli', 'SKILL.md'],
    ['node_modules', '@modelcontextprotocol', 'sdk', 'package.json'],
    ['node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'examples', 'server.js'],
    ['node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'index.js'],
  ]);
  const originallyEmpty = path.join(staging, 'node_modules', 'sample-pkg', 'keep-empty');
  fs.mkdirSync(originallyEmpty, { recursive: true });

  pruneHostPackagedRuntime(staging, { platform: 'darwin', arch: 'arm64' });

  for (const kept of [
    ['node_modules', 'sample-pkg', 'package.json'],
    ['node_modules', 'sample-pkg', 'dist', 'index.js'],
    ['node_modules', 'sample-pkg', 'dist', 'index.mjs'],
    ['node_modules', 'sample-pkg', 'dist', 'index.cjs'],
    ['node_modules', 'sample-pkg', 'LICENSE'],
    ['node_modules', 'sample-pkg', 'LICENCE.txt'],
    ['node_modules', 'sample-pkg', 'NOTICE'],
    ['node_modules', 'sample-pkg', 'COPYING'],
    ['node_modules', 'sample-pkg', 'PATENTS'],
    ['node_modules', 'sample-pkg', 'AUTHORS.md'],
    ['node_modules', 'sample-pkg', 'THIRD_PARTY_LICENSE.md'],
    ['node_modules', 'sample-pkg', 'LICENSE_PDFJS_OPENJPEG'],
    ['node_modules', 'sample-pkg', 'dist', 'utilsBundle.js.LICENSE'],
    ['node_modules', 'sample-pkg', 'docs', 'LICENSE.md'],
    ['node_modules', 'sample-pkg', 'lib', 'history.js'],
    ['node_modules', 'sample-pkg', 'assets', 'lookup.map'],
    ['node_modules', 'sample-pkg', 'assets', 'core.wasm'],
    ['node_modules', 'sample-pkg', 'keep-empty'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'package.json'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'index.js'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'LICENSE.md'],
    ['node_modules', 'exceljs', 'lib', 'doc', 'workbook.js'],
    ['node_modules', '@standard-schema', 'spec', 'package.json'],
    ['node_modules', '@standard-schema', 'spec', 'dist', 'index.js'],
    ['node_modules', 'playwright-core', 'lib', 'tools', 'skills', 'playwright-cli', 'SKILL.md'],
    ['node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'index.js'],
  ]) {
    assert.equal(fs.existsSync(path.join(staging, ...kept)), true, `kept: ${kept.join('/')}`);
  }

  for (const removed of [
    ['node_modules', 'sample-pkg', 'dist', 'index.js.map'],
    ['node_modules', 'sample-pkg', 'dist', 'index.mjs.map'],
    ['node_modules', 'sample-pkg', 'dist', 'index.cjs.map'],
    ['node_modules', 'sample-pkg', 'dist', 'styles.css.map'],
    ['node_modules', 'sample-pkg', 'dist', 'bundle.min.map'],
    ['node_modules', 'sample-pkg', 'dist', 'index.d.ts'],
    ['node_modules', 'sample-pkg', 'dist', 'index.d.ts.map'],
    ['node_modules', 'sample-pkg', 'dist', 'index.d.mts'],
    ['node_modules', 'sample-pkg', 'dist', 'index.d.cts'],
    ['node_modules', 'sample-pkg', 'dist', 'tsconfig.tsbuildinfo'],
    ['node_modules', 'sample-pkg', 'dist', 'index.spec.js'],
    ['node_modules', 'sample-pkg', 'dist', 'helper.test.mjs'],
    ['node_modules', 'sample-pkg', 'types'],
    ['node_modules', 'sample-pkg', 'test'],
    ['node_modules', 'sample-pkg', 'tests'],
    ['node_modules', 'sample-pkg', '__tests__'],
    ['node_modules', 'sample-pkg', 'examples'],
    ['node_modules', 'sample-pkg', 'docs', 'guide.md'],
    ['node_modules', 'sample-pkg', '.github'],
    ['node_modules', 'sample-pkg', 'README.md'],
    ['node_modules', 'sample-pkg', 'README_zh.md'],
    ['node_modules', 'sample-pkg', 'CHANGELOG.md'],
    ['node_modules', 'sample-pkg', 'HISTORY.md'],
    ['node_modules', 'sample-pkg', 'CONTRIBUTING.md'],
    ['node_modules', 'sample-pkg', 'SECURITY.md'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'index.js.map'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'index.d.ts'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'test'],
    ['node_modules', 'sample-pkg', 'node_modules', 'nested-pkg', 'README.md'],
    ['node_modules', 'exceljs', 'README_zh.md'],
    ['node_modules', '@standard-schema', 'spec', 'dist', 'index.d.ts'],
    ['node_modules', '@standard-schema', 'spec', 'README.md'],
    ['node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'examples'],
  ]) {
    assert.equal(fs.existsSync(path.join(staging, ...removed)), false, `removed: ${removed.join('/')}`);
  }
});

const MIT_TEXT = `# demo

## License

Copyright (c) 2013 Example Author

Permission is hereby granted, free of charge, to any person obtaining a copy of this software.
`;
const THIRD_PARTY_TEXT = `# demo

## Licensing

This software contains third-party libraries
used under the terms of the following licences:

| Library | Used under the terms of |
`;

test('a package README is kept without a license file, or when it carries license or attribution text', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'host-package-prune-readme-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (relative: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  };
  const kept: Record<string, string> = {
    'no-license-file/README.md': '# demo\n\nUsage and API.\n\n## License\n\nMIT\n',
    'apache-only/README.md': 'This library is licensed under Apache 2.0.',
    'says-nothing/readme.markdown': '# demo',
    'says-nothing/README_zh.md': '# demo',
    'authors-only/AUTHORS': 'Example Author',
    'authors-only/README.md': '# demo',
    'license-elsewhere/docs/LICENSE': 'MIT',
    'license-elsewhere/README.md': '# demo',
    'license-folder/LICENSE/index.js': '',
    'license-folder/README.md': '# demo',
    'outer/node_modules/no-license-file/README.md': '# demo',
    'full-text/LICENSE': 'MIT',
    'full-text/README.md': MIT_TEXT,
    'full-text/README-LICENSE.md': 'terms',
    'copyright-line/license.md': 'MIT',
    'copyright-line/README': 'Example, (c) 2014 Example Author. MIT.',
    'copyright-entity/COPYING': 'MIT',
    'copyright-entity/README.md': 'Copyright &copy; Example Author',
    '@img/sharp-win32-x64/LICENSE': 'Apache License 2.0',
    '@img/sharp-win32-x64/README.md': THIRD_PARTY_TEXT,
    'tslib/docs/CopyrightNotice.txt': 'notice',
    'copyright-file/docs/COPYRIGHT': 'notice',
  };
  const removed: Record<string, string> = {
    'outer/README.md': '# demo\n\nUsage and API.\n\n## License\n\nMIT\n',
    'copying/README.md': 'Sources that are third-party code can be skipped.',
    'full-text/CHANGELOG.md': MIT_TEXT,
    'no-license-file/CHANGELOG.md': MIT_TEXT,
  };
  for (const [relative, content] of Object.entries({ ...kept, ...removed })) write(relative, content);
  write('outer/License.txt', 'MIT');
  write('copying/COPYING', 'MIT');

  pruneNodeModulesRuntimeJunk(root);

  for (const relative of Object.keys(kept)) assert.equal(fs.existsSync(path.join(root, relative)), true, `kept: ${relative}`);
  for (const relative of Object.keys(removed)) assert.equal(fs.existsSync(path.join(root, relative)), false, `removed: ${relative}`);
});

test('document names are pruned only at the package root', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'host-package-prune-docs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skill = ['playwright-core', 'lib', 'tools', 'skills', 'playwright-component-testing'];
  const kept = [
    [...skill, 'SKILL.md'],
    [...skill, 'references', 'migration.md'],
    ['playwright-core', 'lib', 'README.md'],
    ['playwright-core', 'templates', 'security.md'],
  ];
  const removed = [['playwright-core', 'migration.md'], ['playwright-core', 'SECURITY.md'], ['playwright-core', 'lib', 'index.d.ts']];
  writeFixtureFiles(root, [...kept, ...removed]);

  pruneNodeModulesRuntimeJunk(root);

  for (const parts of kept) assert.equal(fs.existsSync(path.join(root, ...parts)), true, `kept: ${parts.join('/')}`);
  for (const parts of removed) assert.equal(fs.existsSync(path.join(root, ...parts)), false, `removed: ${parts.join('/')}`);
});

test('packaging stops when pruning fails halfway', async t => {
  const failure = (code: string) => Object.assign(new Error(code), { code });
  const modules = async () => {
    const staging = await createStagingFixture(t);
    writeFixtureFiles(staging, [
      ['node_modules', 'demo', 'a.js.map'],
      ['node_modules', 'demo', 'b.js.map'],
      ['node_modules', 'demo', 'types', 'only.d.ts'],
      ['node_modules', 'demo', 'LICENSE'],
      ['node_modules', 'demo', 'README.md'],
    ]);
    return { staging, demo: path.join(staging, 'node_modules', 'demo') };
  };
  const prune = (staging: string) => pruneHostPackagedRuntime(staging, { platform: 'darwin', arch: 'arm64' });
  type Operation = 'rmSync' | 'rmdirSync' | 'readdirSync' | 'readFileSync';
  const failAt = (operation: Operation, target: string, code: string) => {
    const original = fs[operation] as (...args: unknown[]) => unknown;
    return t.mock.method(fs, operation, ((...args: unknown[]) => {
      if (args[0] === target) throw failure(code);
      return original(...args);
    }) as never);
  };

  const cases: [Operation, string[], string][] = [
    ['rmSync', ['b.js.map'], 'EACCES'],
    ['rmdirSync', ['types'], 'EBUSY'],
    ['readdirSync', ['types'], 'EACCES'],
    ['readdirSync', ['..'], 'EACCES'],
    ['readFileSync', ['README.md'], 'EIO'],
  ];
  for (const [operation, parts, code] of cases) {
    const { staging, demo } = await modules();
    const mocked = failAt(operation, path.join(demo, ...parts), code);
    assert.throws(() => prune(staging), { code }, `${operation} ${parts.join('/')}`);
    mocked.mock.restore();
    if (operation === 'rmSync') {
      assert.equal(fs.existsSync(path.join(demo, 'a.js.map')), false);
      assert.equal(fs.existsSync(path.join(demo, 'b.js.map')), true);
    }
  }
  const { staging } = await modules();
  assert.doesNotThrow(() => prune(staging));
});

test('pruneNodeModulesRuntimeJunk ignores missing node_modules directory and does not follow symlinks', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'host-package-prune-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  pruneNodeModulesRuntimeJunk(path.join(root, 'missing'));
  const external = path.join(root, 'external-docs');
  writeFixtureFiles(external, [['README.md'], ['index.d.ts']]);
  const pkg = path.join(root, 'node_modules', 'linked-pkg');
  writeFixtureFiles(pkg, [['package.json'], ['index.js']]);
  if (process.platform !== 'win32') {
    fs.symlinkSync(external, path.join(pkg, 'docs'));
    pruneNodeModulesRuntimeJunk(path.join(root, 'node_modules'));
    assert.equal(fs.existsSync(path.join(external, 'README.md')), true);
    assert.equal(fs.existsSync(path.join(external, 'index.d.ts')), true);
  }
});

test('writeChecksums after pruneHostPackagedRuntime records only kept runtime and license files', async t => {
  const staging = await createStagingFixture(t);
  writeFixtureFiles(staging, [
    ['node_modules', 'demo', 'package.json'],
    ['node_modules', 'demo', 'index.js'],
    ['node_modules', 'demo', 'index.js.map'],
    ['node_modules', 'demo', 'index.d.ts'],
    ['node_modules', 'demo', 'README.md'],
    ['node_modules', 'demo', 'LICENSE'],
    ['node_modules', 'demo', 'test', 'unit.js'],
  ]);
  pruneHostPackagedRuntime(staging, { platform: 'darwin', arch: 'arm64' });
  const hashes = await writeChecksums(staging, false);
  assert.equal('node_modules/demo/index.js' in hashes, true);
  assert.equal('node_modules/demo/LICENSE' in hashes, true);
  assert.equal('node_modules/demo/index.js.map' in hashes, false);
  assert.equal('node_modules/demo/index.d.ts' in hashes, false);
  assert.equal('node_modules/demo/README.md' in hashes, false);
  assert.equal('node_modules/demo/test/unit.js' in hashes, false);
});
