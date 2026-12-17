import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prunePackagedRuntime } from '../forge-prune-runtime';
import { copyRuntimeDependencyTrees } from '../forge-runtime-deps';

const workspaceRequire = createRequire(import.meta.url);
let root;
let fixtureCounter = 0;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-prune-runtime-test-'));
});

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function createBuildFixture() {
  const buildPath = path.join(root, `pkg-${++fixtureCounter}`);
  fs.mkdirSync(path.join(buildPath, 'node_modules'), { recursive: true });
  return buildPath;
}

function writeFiles(baseDir, entries) {
  for (const parts of entries) {
    const filePath = path.join(baseDir, ...parts);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `fixture:${parts.join('/')}`);
  }
}

describe('prunePackagedRuntime', () => {
  it('removes better-sqlite3 test_extension and MSVC debug/link artifacts while keeping better_sqlite3.node', () => {
    const buildPath = createBuildFixture();
    const modules = path.join(buildPath, 'node_modules');
    const removed = [
      ['better-sqlite3', 'deps', 'sqlite3', 'sqlite3.c'],
      ['better-sqlite3', 'src', 'better_sqlite3.cpp'],
      ['better-sqlite3', 'build', 'Release', 'obj', 'better_sqlite3.obj'],
      ['better-sqlite3', 'build', 'Release', 'obj.target', 'sqlite3.o'],
      ['better-sqlite3', 'build', 'Release', 'sqlite3.a'],
      ['better-sqlite3', 'build', 'Release', 'test_extension.node'],
      ['better-sqlite3', 'build', 'Release', 'better_sqlite3.pdb'],
      ['better-sqlite3', 'build', 'Release', 'test_extension.pdb'],
      ['better-sqlite3', 'build', 'Release', 'better_sqlite3.lib'],
      ['better-sqlite3', 'build', 'Release', 'sqlite3.lib'],
      ['better-sqlite3', 'build', 'Release', 'better_sqlite3.exp'],
      ['better-sqlite3', 'build', 'Release', 'better_sqlite3.iobj'],
      ['better-sqlite3', 'build', 'Release', 'better_sqlite3.ipdb'],
      ['better-sqlite3', 'build', 'Release', 'better_sqlite3.ilk'],
      ['better-sqlite3', 'build', 'Release', 'UPPERCASE_SYMBOLS.PDB'],
      ['exceljs', 'dist', 'exceljs.min.js'],
      ['ssh2', 'util', 'pagent.exe'],
    ];
    const kept = [
      ['better-sqlite3', 'build', 'Release', 'better_sqlite3.node'],
      ['better-sqlite3', 'lib', 'database.js'],
      ['better-sqlite3', 'LICENSE'],
      ['better-sqlite3', 'package.json'],
      ['exceljs', 'excel.js'],
      ['exceljs', 'LICENSE'],
      ['ssh2', 'lib', 'index.js'],
      ['ssh2', 'lib', 'agent.js'],
      ['ssh2', 'LICENSE'],
      ['ssh2', 'package.json'],
    ];

    writeFiles(modules, [...removed, ...kept]);
    prunePackagedRuntime(buildPath);
    prunePackagedRuntime(buildPath);

    for (const parts of removed) {
      expect(fs.existsSync(path.join(modules, ...parts))).toBe(false);
    }
    for (const parts of kept) {
      expect(fs.readFileSync(path.join(modules, ...parts), 'utf8')).toBe(
        `fixture:${parts.join('/')}`,
      );
    }
  });

  it('handles missing better-sqlite3, build/Release, exceljs, and ssh2 directories safely', () => {
    const emptyBuildPath = createBuildFixture();
    expect(() => prunePackagedRuntime(emptyBuildPath)).not.toThrow();

    const partialBuildPath = createBuildFixture();
    writeFiles(path.join(partialBuildPath, 'node_modules'), [
      ['better-sqlite3', 'package.json'],
      ['ssh2', 'lib', 'index.js'],
    ]);
    expect(() => prunePackagedRuntime(partialBuildPath)).not.toThrow();
    expect(
      fs.existsSync(path.join(partialBuildPath, 'node_modules', 'better-sqlite3', 'package.json')),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(partialBuildPath, 'node_modules', 'ssh2', 'lib', 'index.js')),
    ).toBe(true);
  });

  it('keeps staged ssh2 requireable and functional for OpenSSH agents after pruning pagent.exe', () => {
    const buildPath = createBuildFixture();
    const stagedModules = path.join(buildPath, 'node_modules');
    const resolvePackageDir = (name, fromDirs) => {
      const options = fromDirs ? { paths: fromDirs } : undefined;
      return path.dirname(workspaceRequire.resolve(`${name}/package.json`, options));
    };

    copyRuntimeDependencyTrees(['ssh2'], stagedModules, resolvePackageDir);
    const pagentPath = path.join(stagedModules, 'ssh2', 'util', 'pagent.exe');
    expect(fs.existsSync(pagentPath)).toBe(true);

    prunePackagedRuntime(buildPath);
    expect(fs.existsSync(pagentPath)).toBe(false);

    const stagedRequire = createRequire(path.join(buildPath, 'probe.cjs'));
    const ssh2 = stagedRequire('ssh2');
    expect(typeof ssh2.Client).toBe('function');
    expect(typeof ssh2.BaseAgent).toBe('function');
    expect(typeof ssh2.createAgent).toBe('function');
    expect(typeof ssh2.utils.parseKey).toBe('function');
    const openSshAgent = ssh2.createAgent('\\\\.\\pipe\\openssh-ssh-agent');
    expect(openSshAgent).toBeInstanceOf(ssh2.OpenSSHAgent);
  });
});
