import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readDependencyPlan } from '../dependencyPlanCore';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

let parent: string;
let root: string;

async function write(file: string, content: string | object): Promise<void> {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, typeof content === 'string' ? content : JSON.stringify(content));
}

async function fingerprint(): Promise<string> {
  const plan = await readDependencyPlan(root);
  if (!plan) throw new Error('expected an install plan');
  return plan.fingerprint;
}

beforeEach(async () => {
  parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-dependency-plan-')));
  root = path.join(parent, 'project');
  await fs.mkdir(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  await write('.gitignore', 'node_modules/\n');
  await write('package.json', { name: 'demo' });
});

afterEach(async () => { await fs.rm(parent, { recursive: true, force: true }); });

describe('install command detection', () => {
  it.each([
    ['pnpm-lock.yaml', 'lockfileVersion: 9', 'pnpm install --frozen-lockfile --ignore-workspace'],
    ['package-lock.json', '{}', 'npm ci'],
    ['npm-shrinkwrap.json', '{}', 'npm ci'],
    ['yarn.lock', '# yarn lockfile v1\n', 'yarn install --frozen-lockfile'],
    ['yarn.lock', '__metadata:\n  version: 8\n', 'yarn install --immutable'],
    ['bun.lock', '{}', 'bun install --frozen-lockfile'],
    ['bun.lockb', 'binary', 'bun install --frozen-lockfile'],
  ])('maps %s to one fixed command', async (lockfile, content, command) => {
    await write(lockfile, content);
    expect(await readDependencyPlan(root)).toMatchObject({ lockfile, command });
  });

  it('installs a pnpm workspace as a workspace', async () => {
    await write('pnpm-lock.yaml', 'lockfileVersion: 9');
    await write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    expect((await readDependencyPlan(root))?.command).toBe('pnpm install --frozen-lockfile');
  });

  it('does not guess between lockfiles unless the project names its package manager', async () => {
    await write('pnpm-lock.yaml', 'lockfileVersion: 9');
    await write('package-lock.json', '{}');
    expect(await readDependencyPlan(root)).toBeNull();
    await write('package.json', { packageManager: 'npm@10.9.2' });
    expect((await readDependencyPlan(root))?.command).toBe('npm ci');
    await write('package.json', { packageManager: 'yarn@4.5.0' });
    expect(await readDependencyPlan(root)).toBeNull();
    await write('package.json', { packageManager: 'npm@https://packages.example.com/npm.tgz' });
    expect(await readDependencyPlan(root)).toBeNull();
  });

  it('offers nothing without a manifest, a lockfile or an ignored install directory', async () => {
    expect(await readDependencyPlan(root)).toBeNull();
    await write('package-lock.json', '{}');
    await write('.gitignore', '');
    expect(await readDependencyPlan(root)).toBeNull();
    await write('.gitignore', 'node_modules/\n');
    await write('package.json', '{ broken');
    expect(await readDependencyPlan(root)).toBeNull();
    await fs.rm(path.join(root, 'package.json'));
    expect(await readDependencyPlan(root)).toBeNull();
  });
});

describe('approval fingerprint', () => {
  beforeEach(async () => {
    await write('package-lock.json', '{}');
    await write('package.json', {
      name: 'demo', version: '1.0.0',
      scripts: { postinstall: 'npm run setup && node scripts/post', setup: 'cd tools && node build.js', test: 'node test.js' },
    });
    await write('packages/child/package.json', { name: 'child', scripts: { prepare: 'node prepare.mjs' } });
    await write('packages/child/prepare.mjs', 'prepare');
    await write('scripts/post.js', 'post');
    await write('tools/build.js', 'build');
    await write('test.js', 'test');
    await write('README.md', 'readme');
  });

  it('ignores changes that installation does not use', async () => {
    const before = await fingerprint();
    await write('README.md', 'changed');
    await write('test.js', 'changed');
    await write('node_modules/other/package.json', { scripts: { install: 'node other.js' } });
    await write('package.json', {
      version: '2.0.0', name: 'demo',
      scripts: { test: 'node other.js', setup: 'cd tools && node build.js', postinstall: 'npm run setup && node scripts/post' },
    });
    expect(await fingerprint()).toBe(before);
  });

  it.each([
    ['the lockfile', 'package-lock.json', '{"changed":true}'],
    ['package manager configuration', '.npmrc', 'ignore-scripts=false'],
    ['a directly called file', 'scripts/post.js', 'changed'],
    ['a file called by a nested script', 'tools/build.js', 'changed'],
    ['a workspace install script', 'packages/child/package.json', { name: 'child', scripts: { prepare: 'node other.mjs' } }],
    ['a file called by a workspace script', 'packages/child/prepare.mjs', 'changed'],
    ['a new untracked package with an install script', 'packages/new/package.json', { scripts: { install: 'node setup.js' } }],
    ['an implicit native build', 'packages/child/binding.gyp', '{}'],
  ])('changes with %s', async (_label, file, content) => {
    const before = await fingerprint();
    await write(file, content);
    expect(await fingerprint()).not.toBe(before);
  });

  it('covers project commands that install scripts call by name', async () => {
    await write('packages/tool/package.json', { name: '@demo/tool', bin: './cli.js' });
    await write('packages/tool/cli.js', 'cli');
    await write('packages/child/package.json', { scripts: { prepare: 'tool generate' } });
    const before = await fingerprint();
    await write('packages/tool/cli.js', 'changed');
    expect(await fingerprint()).not.toBe(before);
  });

  it('covers scripts of other packages when a script fans out', async () => {
    await write('package.json', { scripts: { prepare: 'npm run --workspaces build' } });
    await write('packages/child/package.json', { scripts: { build: 'node prepare.mjs' } });
    const before = await fingerprint();
    await write('packages/child/prepare.mjs', 'changed');
    expect(await fingerprint()).not.toBe(before);
  });

  it('covers configuration inherited from parent folders and the program it selects', async () => {
    await fs.writeFile(path.join(parent, '.yarnrc.yml'), 'yarnPath: ./yarn.cjs\n');
    await fs.writeFile(path.join(parent, 'yarn.cjs'), 'yarn');
    const before = await fingerprint();
    await fs.writeFile(path.join(parent, 'yarn.cjs'), 'changed');
    expect(await fingerprint()).not.toBe(before);
  });

  it('lists the project scripts that installation starts by itself', async () => {
    const plan = await readDependencyPlan(root);
    expect(plan).toMatchObject({ scriptCount: 2 });
    expect(plan?.scripts).toEqual([
      'package.json · postinstall: npm run setup && node scripts/post',
      'packages/child/package.json · prepare: node prepare.mjs',
    ]);
  });
});
