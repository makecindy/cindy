import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { preparePackagedNodePty } from '../forge-node-pty';
import { prunePackagedRuntime } from '../forge-prune-runtime';

const FIXED_NODE_PTY_VERSION = '1.2.0-beta.15';
const windowsFiles = [
  'conpty.node',
  'conpty_console_list.node',
  path.join('conpty', 'conpty.dll'),
  path.join('conpty', 'OpenConsole.exe'),
];
let root;
let fixtureId = 0;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pty-package-'));
});
afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function nativePath(platform, prebuildDir) {
  return path.join(prebuildDir, platform === 'win32' ? 'conpty.node' : 'pty.node');
}

function fixture(platform = 'win32', arch = 'x64') {
  const buildPath = path.join(root, String(++fixtureId));
  const packageDir = path.join(buildPath, 'node_modules', 'node-pty');
  const prebuildDir = path.join(packageDir, 'prebuilds', `${platform}-${arch}`);
  const files = platform === 'win32' ? windowsFiles : ['pty.node', 'spawn-helper'];
  for (const file of files) {
    const target = path.join(prebuildDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'fixture binary');
  }
  return { buildPath, packageDir, prebuildDir, files };
}

function seedBundledConptyCopies(packageDir) {
  const files = [
    ['third_party', 'conpty', '1.23.251008001', 'win10-x64', 'conpty.dll'],
    ['third_party', 'conpty', '1.23.251008001', 'win10-x64', 'OpenConsole.exe'],
    ['third_party', 'conpty', '1.23.251008001', 'win10-arm64', 'conpty.dll'],
    ['third_party', 'conpty', '1.23.251008001', 'win10-arm64', 'OpenConsole.exe'],
    ['build', 'Release', 'conpty', 'conpty.dll'],
    ['build', 'Release', 'conpty', 'OpenConsole.exe'],
    ['build', 'Debug', 'conpty', 'conpty.dll'],
    ['build', 'Debug', 'conpty', 'OpenConsole.exe'],
  ].map((parts) => path.join(packageDir, ...parts));
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'redundant conpty binary');
  }
  return files;
}

describe('native dependency packaging', () => {
  it('pins node-pty to a release containing the Windows ptyHandles synchronization fix', () => {
    const desktopManifest = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    expect(desktopManifest.dependencies['node-pty']).toBe(FIXED_NODE_PTY_VERSION);
    const installedManifest = JSON.parse(
      fs.readFileSync(createRequire(import.meta.url).resolve('node-pty/package.json'), 'utf8'),
    );
    expect(installedManifest.version).toBe(FIXED_NODE_PTY_VERSION);
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'packages and loads the fixed node-pty prebuild for the current platform',
    async () => {
      const sourceDir = path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
      const buildPath = path.join(root, `real-node-pty-${++fixtureId}`);
      const packageDir = path.join(buildPath, 'node_modules', 'node-pty');
      fs.mkdirSync(path.dirname(packageDir), { recursive: true });
      fs.cpSync(sourceDir, packageDir, { recursive: true, dereference: true });
      const stale = ['Release', 'Debug'].flatMap((variant) =>
        ['pty.node', 'conpty.node', 'conpty_console_list.node'].map((file) =>
          path.join(packageDir, 'build', variant, file),
        ),
      );
      for (const file of stale) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'stale local build');
      }

      const prepared = preparePackagedNodePty(buildPath, process.platform, process.arch);
      expect(prepared).toEqual({
        rebuild: false,
        nativePath: path.join(packageDir, 'prebuilds', `${process.platform}-${process.arch}`,
          process.platform === 'win32' ? 'conpty.node' : 'pty.node'),
      });
      expect(fs.statSync(prepared.nativePath).size).toBeGreaterThan(0);
      expect(stale.every((file) => !fs.existsSync(file))).toBe(true);

      const packagedRequire = createRequire(path.join(buildPath, 'package.json'));
      const pty = packagedRequire('node-pty');
      expect(JSON.parse(fs.readFileSync(packagedRequire.resolve('node-pty/package.json'), 'utf8')).version)
        .toBe(FIXED_NODE_PTY_VERSION);

      const token = `CINDY_PTY_PACKAGED_${process.pid}`;
      const isWindows = process.platform === 'win32';
      const terminal = pty.spawn(
        isWindows ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh',
        isWindows ? ['/d', '/q', '/c', `echo ${token}`] : ['-c', `printf '%s\\n' ${token}`],
        {
          name: 'xterm-256color',
          cols: 80,
          rows: 24,
          cwd: buildPath,
          env: process.env,
          ...(isWindows ? { useConptyDll: true } : {}),
        },
      );
      let output = '';
      const exitCode = await new Promise((resolve, reject) => {
        let exited = false;
        let code;
        // real-wait: upper bound for the spawned shell echo; the test resolves on PTY output and exit events.
        const timer = setTimeout(() => {
          try { terminal.kill(); } catch {}
          reject(new Error(`packaged node-pty echo timed out: ${JSON.stringify(output.slice(-200))}`));
        }, 15_000);
        const settle = () => {
          if (!exited || !output.includes(token)) return;
          clearTimeout(timer);
          resolve(code);
        };
        terminal.onData((data) => {
          output += data;
          settle();
        });
        terminal.onExit(({ exitCode: value }) => {
          exited = true;
          code = value;
          settle();
        });
      });
      expect(output).toContain(token);
      expect(exitCode).toBe(0);

      const loadedNative = Object.keys(packagedRequire.cache)
        .map((file) => file.split(path.sep).join('/'))
        .filter((file) => /\/node-pty\/.*\/(?:pty|conpty)\.node$/.test(file));
      expect(loadedNative).toHaveLength(1);
      expect(loadedNative[0]).toContain(`/node-pty/prebuilds/${process.platform}-${process.arch}/`);
      expect(loadedNative[0]).not.toContain('/node-pty/build/');
    },
  );

  it.each([
    ['win32', 'x64'],
    ['win32', 'arm64'],
    ['darwin', 'x64'],
    ['darwin', 'arm64'],
  ])('uses the complete %s/%s prebuild without requiring compilation', (platform, arch) => {
    const f = fixture(platform, arch);
    const other = path.join(f.packageDir, 'prebuilds', 'other-platform');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'pty.node'), 'wrong binding');
    const license = path.join(f.packageDir, 'prebuilds', 'LICENSE');
    fs.writeFileSync(license, 'license');
    expect(preparePackagedNodePty(f.buildPath, platform, arch)).toEqual({
      rebuild: false,
      nativePath: nativePath(platform, f.prebuildDir),
    });
    for (const file of f.files) {
      expect(fs.readFileSync(path.join(f.prebuildDir, file), 'utf8')).toBe('fixture binary');
    }
    expect(fs.existsSync(other)).toBe(false);
    expect(fs.readFileSync(license, 'utf8')).toBe('license');
  });

  it.each(windowsFiles)('rejects a missing Windows runtime file: %s', (file) => {
    const f = fixture();
    fs.unlinkSync(path.join(f.prebuildDir, file));
    expect(() => preparePackagedNodePty(f.buildPath, 'win32', 'x64')).toThrow(
      /prebuild.*incomplete.*Reinstall workspace dependencies/,
    );
  });

  it.each(['empty', 'directory'])('rejects an %s binding instead of compiling it', (kind) => {
    const f = fixture();
    const file = path.join(f.prebuildDir, 'conpty.node');
    fs.unlinkSync(file);
    if (kind === 'empty') fs.writeFileSync(file, '');
    else fs.mkdirSync(file);
    expect(() => preparePackagedNodePty(f.buildPath, 'win32', 'x64')).toThrow('conpty.node');
  });

  it('does not accept prebuilds for another architecture or a stale local build', () => {
    const f = fixture('win32', 'x64');
    const stale = path.join(f.packageDir, 'build', 'Release', 'pty.node');
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, 'local binding');
    expect(() => preparePackagedNodePty(f.buildPath, 'win32', 'arm64')).toThrow('win32-arm64');
    expect(fs.readFileSync(stale, 'utf8')).toBe('local binding');
  });

  it('prevents copied Release and Debug bindings from shadowing valid target prebuilds', () => {
    const f = fixture();
    const stale = ['Release', 'Debug'].flatMap((variant) =>
      ['pty.node', 'conpty.node', 'conpty_console_list.node'].map((file) =>
        path.join(f.packageDir, 'build', variant, file),
      ),
    );
    for (const file of stale) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'local binding');
    }
    const neighbor = path.join(f.packageDir, 'build', 'Release', 'keep.txt');
    fs.writeFileSync(neighbor, 'keep');
    preparePackagedNodePty(f.buildPath, 'win32', 'x64');
    expect(stale.every((file) => !fs.existsSync(file))).toBe(true);
    expect(fs.readFileSync(neighbor, 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(f.prebuildDir, 'conpty.node'), 'utf8')).toBe('fixture binary');
  });

  it.each(['x64', 'arm64'])('prunes Windows/%s node-pty PDB debug symbols while keeping required binaries', (arch) => {
    const f = fixture('win32', arch);
    const pdbs = [
      'conpty.pdb',
      'conpty_console_list.pdb',
      path.join('conpty', 'CONPTY.PDB'),
    ];
    for (const pdb of pdbs) {
      const target = path.join(f.prebuildDir, pdb);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'debug symbols');
    }
    expect(preparePackagedNodePty(f.buildPath, 'win32', arch)).toEqual({
      rebuild: false,
      nativePath: nativePath('win32', f.prebuildDir),
    });
    for (const pdb of pdbs) {
      expect(fs.existsSync(path.join(f.prebuildDir, pdb))).toBe(false);
    }
    for (const file of f.files) {
      expect(fs.readFileSync(path.join(f.prebuildDir, file), 'utf8')).toBe('fixture binary');
    }
  });

  it.each([
    ['win32', 'arm64'],
    ['win32', 'x64'],
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
  ])(
    'prunes third_party/conpty and build conpty copies for %s/%s while retaining target prebuilds',
    (platform, arch) => {
      const f = fixture(platform, arch);
      const redundant = seedBundledConptyCopies(f.packageDir);
      const neighbor = path.join(f.packageDir, 'build', 'Release', 'keep.txt');
      fs.writeFileSync(neighbor, 'keep');
      const expected = {
        rebuild: false,
        nativePath: nativePath(platform, f.prebuildDir),
      };
      expect(preparePackagedNodePty(f.buildPath, platform, arch)).toEqual(expected);
      expect(preparePackagedNodePty(f.buildPath, platform, arch)).toEqual(expected);
      expect(redundant.every((file) => !fs.existsSync(file))).toBe(true);
      expect(fs.existsSync(path.join(f.packageDir, 'third_party'))).toBe(false);
      expect(fs.existsSync(path.join(f.packageDir, 'build', 'Release', 'conpty'))).toBe(false);
      expect(fs.existsSync(path.join(f.packageDir, 'build', 'Debug', 'conpty'))).toBe(false);
      expect(fs.readFileSync(neighbor, 'utf8')).toBe('keep');
      for (const file of f.files) {
        expect(fs.readFileSync(path.join(f.prebuildDir, file), 'utf8')).toBe('fixture binary');
      }
    },
  );

  it('preserves non-conpty third_party entries when pruning third_party/conpty', () => {
    const f = fixture('win32', 'arm64');
    seedBundledConptyCopies(f.packageDir);
    const notice = path.join(f.packageDir, 'third_party', 'NOTICE');
    fs.writeFileSync(notice, 'third party notice');
    preparePackagedNodePty(f.buildPath, 'win32', 'arm64');
    expect(fs.existsSync(path.join(f.packageDir, 'third_party', 'conpty'))).toBe(false);
    expect(fs.readFileSync(notice, 'utf8')).toBe('third party notice');
  });

  it('does not prune third_party/conpty or build/conpty when required prebuild files are missing', () => {
    const f = fixture('win32', 'arm64');
    const redundant = seedBundledConptyCopies(f.packageDir);
    fs.unlinkSync(path.join(f.prebuildDir, 'conpty', 'conpty.dll'));
    expect(() => preparePackagedNodePty(f.buildPath, 'win32', 'arm64')).toThrow('conpty.dll');
    expect(redundant.every((file) => fs.existsSync(file))).toBe(true);
  });

  it('rejects a missing macOS spawn-helper before changing the package', () => {
    const f = fixture('darwin', 'arm64');
    fs.unlinkSync(path.join(f.prebuildDir, 'spawn-helper'));
    expect(() => preparePackagedNodePty(f.buildPath, 'darwin', 'arm64')).toThrow('spawn-helper');
  });

  it.each(['x64', 'arm64'])('keeps the existing Linux/%s source build and prunes bundled conpty copies', (arch) => {
    const f = fixture('linux', arch);
    const redundant = seedBundledConptyCopies(f.packageDir);
    const source = path.join(f.packageDir, 'src', 'unix', 'pty.cc');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, 'build input');
    expect(preparePackagedNodePty(f.buildPath, 'linux', arch)).toEqual({
      rebuild: true,
      nativePath: path.join(f.packageDir, 'build', 'Release', 'pty.node'),
    });
    expect(fs.existsSync(f.prebuildDir)).toBe(false);
    expect(redundant.every((file) => !fs.existsSync(file))).toBe(true);
    expect(fs.existsSync(path.join(f.packageDir, 'third_party'))).toBe(false);
    expect(fs.existsSync(path.join(f.packageDir, 'build', 'Release', 'conpty'))).toBe(false);
    expect(fs.existsSync(path.join(f.packageDir, 'build', 'Debug', 'conpty'))).toBe(false);
    expect(fs.readFileSync(source, 'utf8')).toBe('build input');
  });

  it('prunes build-only SQLite files and ExcelJS browser bundles, retaining runtime and licenses', () => {
    const f = fixture();
    const modules = path.join(f.buildPath, 'node_modules');
    const removed = [
      ['@mixmark-io', 'domino', 'test', 'html5lib-tests.json'],
      ['better-sqlite3', 'deps', 'sqlite3', 'sqlite3.c'],
      ['better-sqlite3', 'src', 'better_sqlite3.cpp'],
      ['better-sqlite3', 'build', 'Release', 'obj', 'gen', 'sqlite3.c'],
      ['better-sqlite3', 'build', 'Release', 'obj.target', 'sqlite3.o'],
      ['better-sqlite3', 'build', 'Release', 'sqlite3.a'],
      ['exceljs', 'dist', 'exceljs.js.map'],
    ];
    const kept = [
      ['@mixmark-io', 'domino', 'lib', 'index.js'],
      ['better-sqlite3', 'build', 'Release', 'better_sqlite3.node'],
      ['better-sqlite3', 'lib', 'database.js'],
      ['better-sqlite3', 'LICENSE'],
      ['exceljs', 'excel.js'],
      ['exceljs', 'lib', 'exceljs.nodejs.js'],
      ['exceljs', 'LICENSE'],
    ];
    for (const parts of [...removed, ...kept]) {
      const file = path.join(modules, ...parts);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'fixture');
    }
    prunePackagedRuntime(f.buildPath);
    prunePackagedRuntime(f.buildPath);
    for (const parts of removed) expect(fs.existsSync(path.join(modules, ...parts))).toBe(false);
    for (const parts of kept)
      expect(fs.readFileSync(path.join(modules, ...parts), 'utf8')).toBe('fixture');
  });
});
