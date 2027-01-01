import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { memoryScopeDirName, sanitizeWorkdir } from '@cindy/maker-core';
import { assertLocalScopeDirectory, localScopeDirectory } from '@cindy/maker-core/memory-scope-directory';

import { ownerScopedPath } from '../dataOwnerPath.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { legacyTeammateProjectMemoryDir, readTeammateMemories, teammateMemoryDirs } from '../maker-ipc/botProjectMemory.js';
import { guestAdoptionPathMapper } from '../guestAdoptionPaths.js';
import {
  copyGuestOwnerFiles,
  countOwnerMemoryFiles,
  discardGuestOwnerFileCopies,
  forgetGuestOwnerFileCopies,
} from '../guestAdoptionFiles.js';

const roots: string[] = [];

function root(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-adoption-files-'));
  roots.push(dir);
  return dir;
}

function write(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function fixtureGit(userData: string) {
  const home = path.join(userData, 'git-home');
  fs.mkdirSync(home);
  return (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function physicalPath(file: string): string {
  expect(path.isAbsolute(file)).toBe(true);
  return path.normalize(fs.realpathSync.native(file));
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('guest adoption files', () => {
  it('omits whole linked checkouts and retains independent repository files and sibling folders', async () => {
    const userData = root();
    const home = path.join(userData, 'git-home');
    fs.mkdirSync(home);
    const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
    const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const source = ownerScopedPath(userData, 'local-v1', 'bots', 'buddy', 'workspace');
    const target = ownerScopedPath(userData, 'owner-a', 'bots', 'buddy', 'workspace');
    const checkout = path.join(source, '.cindy-worktrees', 'task');
    const legacy = path.join(source, '.xdt-worktrees', 'task');
    const externalLayout = path.join(source, 'custom-checkout');
    fs.mkdirSync(source, { recursive: true });
    run(source, 'init', '-q');
    run(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture');
    for (const dir of [checkout, legacy, externalLayout]) run(source, 'worktree', 'add', '-q', '--detach', dir);
    const index = (dir: string) => run(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    const oldIndex = fs.readFileSync(index(checkout));
    const rawCopy = path.join(userData, 'unfiltered-copy');
    fs.cpSync(checkout, rawCopy, { recursive: true });
    expect(index(rawCopy)).toBe(index(checkout));
    write(path.join(source, '.cindy-worktrees-other', 'keep'), 'kept');
    write(path.join(source, 'custom-checkout-other', 'keep'), 'kept');

    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: true, memory: false, partners: true,
    });
    const map = guestAdoptionPathMapper(workspaces);
    for (const dir of [checkout, legacy, externalLayout]) {
      expect(fs.existsSync(path.join(target, path.relative(source, dir)))).toBe(false);
      expect(map(path.join(dir, 'sub'))).toBe(path.join(dir, 'sub'));
    }
    expect(index(target)).not.toBe(index(source));
    expect(fs.existsSync(path.join(target, '.git', 'worktrees'))).toBe(false);
    expect(map(path.join(source, 'custom-checkout-other'))).toBe(path.join(target, 'custom-checkout-other'));
    expect(fs.readFileSync(path.join(target, '.cindy-worktrees-other', 'keep'), 'utf8')).toBe('kept');
    expect(fs.readFileSync(index(checkout))).toEqual(oldIndex);
  });

  it('retains a submodule whose relative Git pointers stay inside the copied workspace', async () => {
    const userData = root();
    const run = fixtureGit(userData);
    const moduleSource = path.join(userData, 'module');
    const source = ownerScopedPath(userData, 'local-v1', 'bots', 'buddy', 'workspace');
    const target = ownerScopedPath(userData, 'owner-a', 'bots', 'buddy', 'workspace');
    for (const directory of [source, moduleSource]) {
      fs.mkdirSync(directory, { recursive: true });
      run(directory, 'init', '-q');
      run(directory, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture');
    }
    run(source, '-c', 'protocol.file.allow=always', 'submodule', 'add', moduleSource, 'component');
    const selection = { projects: true, memory: false, partners: true };
    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', selection);
    const copied = path.join(target, 'component');
    expect(guestAdoptionPathMapper(workspaces)(path.join(source, 'component'))).toBe(copied);
    const copiedRoot = physicalPath(target);
    const copiedMetadata = path.join(copiedRoot, '.git', 'modules', 'component');
    expect(physicalPath(run(copied, 'rev-parse', '--show-toplevel'))).toBe(path.join(copiedRoot, 'component'));
    expect(physicalPath(run(copied, 'rev-parse', '--absolute-git-dir'))).toBe(copiedMetadata);
    write(path.join(copied, 'account-file'), 'account only');
    run(copied, 'add', 'account-file');
    const index = (dir: string) => run(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    expect(physicalPath(index(copied))).toBe(path.join(copiedMetadata, 'index'));
    expect(run(path.join(source, 'component'), 'ls-files')).toBe('');
    const originalWorktree = run(path.join(source, 'component'), 'config', '--get', 'core.worktree');
    run(path.join(source, 'component'), 'config', 'core.worktree', path.join(source, 'component'));
    const unsafe = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-b', selection);
    const unsafeCopy = ownerScopedPath(userData, 'owner-b', 'bots', 'buddy', 'workspace', 'component');
    expect(fs.existsSync(unsafeCopy)).toBe(false);
    expect(guestAdoptionPathMapper(unsafe)(path.join(source, 'component'))).toBe(path.join(source, 'component'));
    run(path.join(source, 'component'), 'config', 'core.worktree', originalWorktree);
    const alternates = path.join(source, '.git', 'modules', 'component', 'objects', 'info', 'alternates');
    write(alternates, path.join(moduleSource, '.git', 'objects').split(path.sep).join('/') + '\n');
    const borrowed = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-c', selection);
    const borrowedCopy = ownerScopedPath(userData, 'owner-c', 'bots', 'buddy', 'workspace');
    expect(fs.existsSync(path.join(borrowedCopy, 'component'))).toBe(false);
    expect(fs.existsSync(path.join(borrowedCopy, '.git', 'modules', 'component'))).toBe(false);
    expect(guestAdoptionPathMapper(borrowed)(path.join(source, 'component'))).toBe(path.join(source, 'component'));
    expect(fs.existsSync(alternates)).toBe(true);
  });

  it('does not publish checkouts with an absolute Git hooks directory inside the guest profile', async () => {
    const userData = root();
    const run = fixtureGit(userData);
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'buddy');
    const owner = ownerScopedPath(userData, 'owner-a', 'bots', 'buddy');
    const external = ownerScopedPath(userData, 'local-v1') + '-external';
    fs.mkdirSync(external, { recursive: true });
    const fixtures = [
      ['bound', path.join(guest, 'bound', 'project hooks')],
      ['relative', 'project hooks'],
      ['external', external],
    ];
    const settings = (directory: string) =>
      `[core]\nrepositoryformatversion = 0\nhooksPath = "${directory.split(path.sep).join('/')}"\n`;
    for (const [name, directory] of fixtures) {
      write(path.join(guest, name, '.git', 'config'), settings(directory));
      write(path.join(guest, name, 'project hooks', 'fixture.txt'), 'fixture');
    }
    const rawCopy = path.join(userData, 'raw-copy');
    fs.cpSync(path.join(guest, 'bound'), rawCopy, { recursive: true });
    expect(run(rawCopy, 'config', '--file', '.git/config', '--get', 'core.hooksPath'))
      .toBe(path.join(guest, 'bound', 'project hooks').split(path.sep).join('/'));
    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: true, memory: false, partners: true,
    });
    expect(workspaces[0]?.linkedCheckouts).toContain(path.join(guest, 'bound'));
    expect(guestAdoptionPathMapper(workspaces)(path.join(guest, 'bound'))).toBe(path.join(guest, 'bound'));
    expect(fs.existsSync(path.join(owner, 'bound'))).toBe(false);
    for (const [name, directory] of fixtures) {
      expect(fs.readFileSync(path.join(guest, name, '.git', 'config'), 'utf8')).toBe(settings(directory));
      if (name === 'bound') continue;
      expect(fs.readFileSync(path.join(owner, name, '.git', 'config'), 'utf8')).toBe(settings(directory));
      expect(fs.readFileSync(path.join(owner, name, 'project hooks', 'fixture.txt'), 'utf8')).toBe('fixture');
    }
  });

  it('excludes directory-form Git bindings that would still point to the guest workspace', async () => {
    const userData = root();
    const run = fixtureGit(userData);
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'buddy');
    const target = ownerScopedPath(userData, 'owner-a', 'bots', 'buddy');
    const bound = path.join(guest, 'workspace');
    const independent = path.join(guest, 'workspace-other');
    for (const dir of [bound, independent]) {
      fs.mkdirSync(dir, { recursive: true });
      run(dir, 'init', '-q');
      write(path.join(dir, 'source-file'), 'fixture');
      run(dir, 'add', 'source-file');
    }
    const config = path.join(bound, '.git', 'config');
    fs.appendFileSync(config, `\n[core] worktree = "${bound.split(path.sep).join('/')}"\n`);
    fs.appendFileSync(path.join(independent, '.git', 'config'), '\n[core]\n\tworktree = ".."\n');
    const original = fs.readFileSync(config);
    const rawCopy = path.join(userData, 'raw-copy');
    fs.cpSync(bound, rawCopy, { recursive: true });
    const top = (dir: string) => physicalPath(run(dir, 'rev-parse', '--show-toplevel'));
    const index = (dir: string) => physicalPath(run(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index'));
    expect(top(rawCopy)).toBe(physicalPath(bound));
    expect(index(rawCopy)).toBe(physicalPath(path.join(rawCopy, '.git', 'index')));

    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: true, memory: false, partners: true,
    });
    const map = guestAdoptionPathMapper(workspaces);
    expect(workspaces[0]?.linkedCheckouts).toContain(bound);
    expect(map(bound)).toBe(bound);
    expect(fs.existsSync(path.join(target, 'workspace'))).toBe(false);
    const copied = path.join(target, 'workspace-other');
    expect(map(independent)).toBe(copied);
    expect(top(copied)).toBe(physicalPath(copied));
    expect(index(copied)).toBe(physicalPath(path.join(copied, '.git', 'index')));
    expect(fs.readFileSync(config)).toEqual(original);

    const existing = ownerScopedPath(userData, 'owner-b', 'bots', 'buddy', 'workspace-other');
    const existingConfig = path.join(existing, '.git', 'config');
    write(existingConfig, original.toString('utf8'));
    const retry = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-b', {
      projects: true, memory: false, partners: true,
    });
    expect(guestAdoptionPathMapper(retry)(independent)).toBe(independent);
    expect(fs.readFileSync(existingConfig)).toEqual(original);
    expect(fs.existsSync(path.join(existing, 'source-file'))).toBe(false);
  });

  it('keeps project locks and empty directories without carrying nested Git metadata locks', async () => {
    const userData = root();
    const run = fixtureGit(userData);
    const source = ownerScopedPath(userData, 'local-v1', 'bots', 'buddy', 'workspace');
    const target = ownerScopedPath(userData, 'owner-a', 'bots', 'buddy', 'workspace');
    for (const relative of ['', 'nested']) {
      const repo = path.join(source, relative);
      fs.mkdirSync(path.join(repo, 'empty'), { recursive: true });
      run(repo, 'init', '-q');
      write(path.join(repo, 'project.lock'), 'dependency lock');
      write(path.join(repo, '.git', 'index.lock'), 'runtime lock');
      write(path.join(repo, '.git', 'refs', 'heads', 'fixture.lock'), 'runtime ref lock');
    }
    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: true, memory: false, partners: true,
    });
    for (const relative of ['', 'nested']) {
      const original = path.join(source, relative);
      const copied = path.join(target, relative);
      expect(fs.readFileSync(path.join(original, '.git', 'index.lock'), 'utf8')).toBe('runtime lock');
      expect(fs.readFileSync(path.join(original, '.git', 'refs', 'heads', 'fixture.lock'), 'utf8')).toBe('runtime ref lock');
      expect(fs.existsSync(path.join(copied, '.git', 'index.lock'))).toBe(false);
      expect(fs.existsSync(path.join(copied, '.git', 'refs', 'heads', 'fixture.lock'))).toBe(false);
      expect(fs.readdirSync(path.join(copied, 'empty'))).toEqual([]);
      expect(fs.readFileSync(path.join(copied, 'project.lock'), 'utf8')).toBe('dependency lock');
      run(copied, 'add', 'project.lock');
      expect(run(copied, 'ls-files')).toBe('project.lock');
      expect(fs.existsSync(path.join(original, '.git', 'index'))).toBe(false);
    }
  });

  it('excludes directory-form repositories that borrow objects outside their checkout', async () => {
    const userData = root();
    const run = fixtureGit(userData);
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'buddy');
    const target = ownerScopedPath(userData, 'owner-a', 'bots', 'buddy');
    const donor = path.join(guest, 'donor');
    fs.mkdirSync(donor, { recursive: true });
    run(donor, 'init', '-q');
    run(donor, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'fixture');
    const cases = ['absolute', 'relative', 'missing', 'multiple'];
    for (const name of cases) {
      const checkout = path.join(guest, name);
      run(guest, 'clone', '-q', '--shared', donor, checkout);
      const objects = path.join(checkout, '.git', 'objects');
      const alternates = path.join(objects, 'info', 'alternates');
      const absolute = path.join(donor, '.git', 'objects').split(path.sep).join('/');
      if (name === 'relative') write(alternates, path.relative(objects, absolute).split(path.sep).join('/') + '\n');
      if (name === 'missing') write(alternates, '../missing-objects\n');
      if (name === 'multiple') write(alternates, absolute + '\n../missing-objects\n');
      if (name !== 'missing') expect(run(checkout, 'cat-file', '-t', 'HEAD')).toBe('commit');
    }
    const original = cases.map((name) => fs.readFileSync(path.join(guest, name, '.git', 'objects', 'info', 'alternates')));
    const internal = path.join(guest, 'internal');
    run(guest, 'clone', '-q', '--shared', donor, internal);
    const internalObjects = path.join(internal, '.git', 'objects');
    fs.cpSync(path.join(donor, '.git', 'objects'), path.join(internalObjects, 'contained'), { recursive: true });
    write(path.join(internalObjects, 'info', 'alternates'), 'contained\n');
    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: true, memory: false, partners: true,
    });
    const map = guestAdoptionPathMapper(workspaces);
    for (const [index, name] of cases.entries()) {
      const checkout = path.join(guest, name);
      expect(fs.existsSync(path.join(target, name))).toBe(false);
      expect(map(checkout)).toBe(checkout);
      expect(fs.readFileSync(path.join(checkout, '.git', 'objects', 'info', 'alternates'))).toEqual(original[index]);
    }
    expect(run(path.join(target, 'donor'), 'cat-file', '-t', 'HEAD')).toBe('commit');
    expect(map(internal)).toBe(path.join(target, 'internal'));
    expect(run(path.join(target, 'internal'), 'cat-file', '-t', 'HEAD')).toBe('commit');
  });

  it('copies matching legacy and active generated memory into readable scopes without mixing collisions', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    const seedMemory = (rootPath: string, name: string, absPath: string, note: string) => {
      write(path.join(rootPath, name, 'meta.json'), JSON.stringify({ absPath, retained: true }));
      write(path.join(rootPath, name, 'notes.md'), note);
    };
    for (const bot of ['legacy', 'generation', 'collision', 'moved']) fs.mkdirSync(guest('bots', bot), { recursive: true });
    const guestMemory = guest('maker-memory');
    const ownerMemory = owner('maker-memory');
    const oldLegacy = guest('bots', 'legacy', 'workspace');
    const newLegacy = owner('bots', 'legacy', 'workspace');
    fs.mkdirSync(oldLegacy);
    const oldGenerated = guest('bots', 'generation');
    const generated = memoryScopeDirName(oldGenerated);
    const oldMoved = guest('bots', 'moved', 'workspace');
    fs.mkdirSync(oldMoved);
    write(guest('bots', 'moved', 'project-memory-move.json'), '{}');
    seedMemory(guestMemory, sanitizeWorkdir(oldMoved), oldMoved, 'retired teammate memory');
    seedMemory(guestMemory, memoryScopeDirName(oldMoved), oldMoved, 'active teammate memory');

    seedMemory(guestMemory, sanitizeWorkdir(oldLegacy), oldLegacy, 'legacy');
    seedMemory(guestMemory, memoryScopeDirName(oldLegacy), oldLegacy, 'canonical teammate memory');
    seedMemory(guestMemory, generated, oldGenerated, 'retired');
    write(path.join(guestMemory, generated, '.cindy-memory-merged-v1.json'), '{}');
    seedMemory(guestMemory, generated + '~1', oldGenerated, 'active');
    seedMemory(guestMemory, generated + '~2', oldGenerated, 'not active');
    const targetGenerated = owner('bots', 'generation');
    seedMemory(ownerMemory, sanitizeWorkdir(targetGenerated), oldGenerated, 'unrelated legacy collision');
    const wrongOwner = guest('bots', 'generation', 'workspace-mismatch');
    const mismatched = memoryScopeDirName(guest('bots', 'generation', 'other-workspace'));
    seedMemory(guestMemory, mismatched, wrongOwner, 'mismatched owner');
    const oldCollision = guest('bots', 'collision');
    const targetCollision = owner('bots', 'collision');
    const collisionName = memoryScopeDirName(targetCollision);
    seedMemory(guestMemory, memoryScopeDirName(oldCollision), oldCollision, 'guest collision');
    write(path.join(guestMemory, memoryScopeDirName(oldCollision), 'extra.md'), 'must not mix');
    seedMemory(ownerMemory, collisionName, targetCollision, 'existing');
    const selection = { projects: true, memory: true, partners: true };
    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', selection);
    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', selection);
    expect(await legacyTeammateProjectMemoryDir(owner(), newLegacy)).toBe(path.join(ownerMemory, sanitizeWorkdir(newLegacy)));
    for (const [scope, name, note] of [
      [newLegacy, memoryScopeDirName(newLegacy), 'canonical teammate memory'],
      [owner('bots', 'generation'), memoryScopeDirName(owner('bots', 'generation')), 'active'],
      [owner('bots', 'moved', 'workspace'), memoryScopeDirName(owner('bots', 'moved', 'workspace')), 'active teammate memory'],
    ]) {
      const scopeDir = localScopeDirectory(ownerMemory, scope);
      expect(scopeDir).toBe(path.join(ownerMemory, name));
      assertLocalScopeDirectory(scopeDir, scope);
      expect(fs.readFileSync(path.join(scopeDir, 'notes.md'), 'utf8')).toBe(note);
      expect(JSON.parse(fs.readFileSync(path.join(ownerMemory, name, 'meta.json'), 'utf8')))
        .toEqual({ absPath: scope, retained: true });
    }
    expect(await readTeammateMemories(await teammateMemoryDirs(owner(), 'legacy', true)))
      .toEqual([{ filename: 'notes.md', content: 'legacy' }]);
    expect(fs.readFileSync(path.join(ownerMemory, sanitizeWorkdir(targetGenerated), 'notes.md'), 'utf8'))
      .toBe('unrelated legacy collision');
    expect(fs.readFileSync(path.join(ownerMemory, collisionName, 'notes.md'), 'utf8')).toBe('existing');
    expect(fs.existsSync(path.join(ownerMemory, collisionName, 'extra.md'))).toBe(false);
    expect(fs.readFileSync(path.join(guestMemory, generated + '~1', 'notes.md'), 'utf8')).toBe('active');
    expect(fs.existsSync(path.join(ownerMemory, generated + '~2'))).toBe(false);
    expect(fs.existsSync(path.join(ownerMemory, mismatched))).toBe(false);
    expect(fs.existsSync(path.join(ownerMemory, sanitizeWorkdir(owner('bots', 'moved', 'workspace'))))).toBe(false);
    expect(fs.readFileSync(path.join(guestMemory, mismatched, 'notes.md'), 'utf8')).toBe('mismatched owner');
  });

  it.each(['discard', 'failed copy', 'added file', 'replaced directory'])(
    'keeps nested remapped memory recoverable after %s', async (scenario) => {
      const userData = root();
      const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
      const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
      const from = guest('bots', 'bot');
      const to = owner('bots', 'bot');
      const guestScope = guest('maker-memory', memoryScopeDirName(from));
      const ownerScope = owner('maker-memory', memoryScopeDirName(to));
      const file = (scope: string) => path.join(scope, 'nested', 'deep', 'notes.md');
      fs.mkdirSync(from, { recursive: true });
      write(path.join(guestScope, 'meta.json'), JSON.stringify({ absPath: from }));
      write(path.join(guestScope, 'notes.md'), 'top-level');
      write(file(guestScope), 'nested');
      fs.mkdirSync(path.join(guestScope, 'empty'));
      write(owner('maker-memory', 'unrelated', 'notes.md'), 'existing');
      const ordinary = owner('maker-memory', 'ordinary', 'nested', 'notes.md');
      write(guest('maker-memory', 'ordinary', 'nested', 'notes.md'), 'ordinary');
      const copy = () => copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
        projects: false, memory: true, partners: true,
      });
      if (scenario === 'failed copy') {
        const link = fs.promises.link.bind(fs.promises);
        const failure = vi.spyOn(fs.promises, 'link').mockImplementation(async (stage, target) => {
          if (target === file(ownerScope)) throw Object.assign(new Error('fixture failure'), { code: 'EIO' });
          return link(stage, target);
        });
        await expect(copy()).rejects.toThrow('fixture failure');
        failure.mockRestore();
      } else {
        await copy();
        expect(fs.readFileSync(file(ownerScope), 'utf8')).toBe('nested');
        expect(fs.existsSync(path.join(ownerScope, 'empty'))).toBe(false);
      }
      const ownedNested = path.join(ownerScope, 'nested', 'deep');
      const later = path.join(ownedNested, 'added.md');
      if (scenario === 'added file') write(later, 'added');
      if (scenario === 'replaced directory') {
        fs.renameSync(ownedNested, ownedNested + '-original');
        fs.mkdirSync(ownedNested);
      }
      await discardGuestOwnerFileCopies(userData, 'owner-a');
      expect(fs.existsSync(ordinary)).toBe(false);
      if (scenario === 'added file' || scenario === 'replaced directory') {
        if (scenario === 'added file') expect(fs.readFileSync(later, 'utf8')).toBe('added');
        else expect(fs.readdirSync(ownedNested)).toEqual([]);
      } else {
        expect(fs.existsSync(ownerScope)).toBe(false);
        await copy();
        expect(fs.readFileSync(path.join(ownerScope, 'notes.md'), 'utf8')).toBe('top-level');
        expect(fs.readFileSync(file(ownerScope), 'utf8')).toBe('nested');
        expect(JSON.parse(fs.readFileSync(path.join(ownerScope, 'meta.json'), 'utf8'))).toEqual({ absPath: to });
        expect(fs.existsSync(path.join(ownerScope, 'empty'))).toBe(false);
        expect(fs.readFileSync(ordinary, 'utf8')).toBe('ordinary');
      }
      expect(fs.readFileSync(owner('maker-memory', 'unrelated', 'notes.md'), 'utf8')).toBe('existing');
      expect(fs.readFileSync(file(guestScope), 'utf8')).toBe('nested');
      expect(JSON.parse(fs.readFileSync(path.join(guestScope, 'meta.json'), 'utf8'))).toEqual({ absPath: from });
    },
  );

  it('leaves task responsibility runtime locks in the guest buddy root', async () => {
    const userData = root();
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'bot');
    const owner = ownerScopedPath(userData, 'owner-a', 'bots', 'bot');
    const name = 'task-responsibility.v1.json.lock';
    const guestLock = path.join(guest, name);
    const ownerLock = path.join(owner, name);
    const records = '{"version":1,"tasks":{}}';
    const companions = [
      name + '.reclaim',
      name + '.reclaim.d/fixture',
      name + '.release-999-12345678-1234-1234-1234-123456789abc',
      name + '.stale-999-12345678-1234-1234-1234-123456789abc',
      name + '.reclaim-stale-999-12345678-1234-1234-1234-123456789abc',
    ];
    const retained = ['task-responsibility.v1.json', 'yarn.lock', name + '.notes', 'workspace/' + name,
      'workspace/packages/nested/' + name + '.reclaim'];
    for (const file of retained) write(path.join(guest, file), records);
    const lockOptions = { label: 'task responsibility fixture', waitMs: 0 };
    await withCrossProcessLock(guestLock, lockOptions, async (lock) => {
      expect(lock.held).toBe(true);
      const rawLock = fs.readFileSync(guestLock, 'utf8');
      for (const file of companions) write(path.join(guest, file), 'runtime');
      try {
        await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: false, partners: true });
        expect(fs.readFileSync(guestLock, 'utf8')).toBe(rawLock);
        for (const file of companions) expect(fs.readFileSync(path.join(guest, file), 'utf8')).toBe('runtime');
      } finally {
        for (const file of companions) fs.unlinkSync(path.join(guest, file));
        fs.rmdirSync(path.join(guest, name + '.reclaim.d'));
      }
    });
    expect(fs.existsSync(guestLock)).toBe(false);
    const acquire = (file: string) => withCrossProcessLock(file, lockOptions, async (lock) => lock);
    expect(await acquire(guestLock)).toEqual({ held: true });
    expect(await acquire(ownerLock)).toEqual({ held: true });
    expect(fs.existsSync(ownerLock)).toBe(false);
    for (const file of companions) expect(fs.existsSync(path.join(owner, file))).toBe(false);
    for (const file of retained) expect(fs.readFileSync(path.join(owner, file), 'utf8')).toBe(records);
  });

  it('counts memories without the generated index', () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    write(guest('user-memory', 'user_role.md'), 'fixture');
    write(guest('user-memory', 'MEMORY.md'), 'index');
    write(guest('maker-memory', '-work-app', 'project_notes.md'), 'fixture');
    write(guest('maker-memory', '-work-app', 'fts.db'), 'index');
    expect(countOwnerMemoryFiles(userData, 'local-v1')).toBe(2);
    expect(countOwnerMemoryFiles(userData, 'owner-a')).toBe(0);
  });

  it('copies picked files without overwriting or carrying search indexes', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('model-groups.json'), 'guest-groups');
    write(guest('project-icons.json'), 'guest-icons');
    write(guest('memory-settings.json'), 'guest-memory-settings');
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    write(guest('maker-memory', '-work-app', 'project_notes.md'), 'guest-project-memory');
    write(guest('maker-memory', '-work-app', 'fts.db'), 'index');
    write(guest('maker-memory', '-work-app', 'fts.db-wal'), 'index');
    write(owner('model-groups.json'), 'owner-groups');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });

    expect(fs.readFileSync(owner('model-groups.json'), 'utf8')).toBe('owner-groups');
    expect(fs.existsSync(owner('project-icons.json'))).toBe(false);
    expect(fs.readFileSync(owner('memory-settings.json'), 'utf8')).toBe('guest-memory-settings');
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');
    expect(fs.readFileSync(owner('maker-memory', '-work-app', 'project_notes.md'), 'utf8')).toBe(
      'guest-project-memory',
    );
    expect(fs.existsSync(owner('maker-memory', '-work-app', 'fts.db'))).toBe(false);
    expect(fs.existsSync(owner('maker-memory', '-work-app', 'fts.db-wal'))).toBe(false);
    expect(fs.readFileSync(guest('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: true, memory: false, partners: false });
    expect(fs.readFileSync(owner('project-icons.json'), 'utf8')).toBe('guest-icons');
  });

  it('adopts read-only files such as Git objects', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    const objectPath = guest('bots', 'cindy-default', 'workspace', '.git', 'objects', 'ab', 'cdef');
    write(objectPath, 'git-object');
    fs.chmodSync(objectPath, 0o444);

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: false, partners: true });

    const copied = owner('bots', 'cindy-default', 'workspace', '.git', 'objects', 'ab', 'cdef');
    expect(fs.readFileSync(copied, 'utf8')).toBe('git-object');
    expect(fs.statSync(copied).mode & 0o200).not.toBe(0);
    expect(fs.statSync(objectPath).mode & 0o777).toBe(0o444);
  });

  it('undoes only the files it copied when the adoption is abandoned', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('model-groups.json'), 'guest-groups');
    write(guest('provider-order-prefs.json'), 'guest-order');
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    write(guest('maker-memory', '-work-app', 'project_notes.md'), 'guest-project-memory');
    write(owner('model-groups.json'), 'owner-groups');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: true, memory: true, partners: false });
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(true);
    fs.appendFileSync(
      owner('guest-adoption-copied-files.jsonl'),
      [
        JSON.stringify({ copy: guest('model-groups.json'), stage: guest('model-groups.json') }),
        JSON.stringify({ copy: owner('model-groups.json'), stage: owner('model-groups.json') }),
        JSON.stringify(guest('model-groups.json')),
        'not-json',
        '',
      ].join('\n'),
    );

    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('model-groups.json'), 'utf8')).toBe('owner-groups');
    expect(fs.existsSync(owner('provider-order-prefs.json'))).toBe(false);
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
    expect(fs.existsSync(owner('maker-memory', '-work-app', 'project_notes.md'))).toBe(false);
    expect(fs.existsSync(owner('guest-adoption-copied-files.jsonl'))).toBe(false);
    expect(fs.existsSync(owner('guest-adoption-staging'))).toBe(false);
    expect(fs.readFileSync(guest('model-groups.json'), 'utf8')).toBe('guest-groups');
    expect(countOwnerMemoryFiles(userData, 'owner-a')).toBe(0);
    await expect(discardGuestOwnerFileCopies(userData, 'owner-a')).resolves.toBeUndefined();
  });

  it('never publishes a copy it could not record', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    fs.mkdirSync(owner('guest-adoption-copied-files.jsonl'), { recursive: true });

    await expect(
      copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false }),
    ).rejects.toThrow();

    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
  });

  it('only shows a copied file once it is complete, so a retry after a crash finishes it', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    vi.spyOn(fs.promises, 'link').mockRejectedValueOnce(Object.assign(new Error('fixture'), { code: 'EIO' }));

    await expect(
      copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false }),
    ).rejects.toMatchObject({ code: 'EIO' });
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
  });

  it('keeps a retry undoable after power loss cut the last copy record short', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    write(owner('guest-adoption-copied-files.jsonl'), '{"copy":"');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
  });

  it('never undoes a file the account wrote itself while the copy was in flight', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    const link = fs.promises.link.bind(fs.promises);
    vi.spyOn(fs.promises, 'link').mockImplementationOnce(async (existing, created) => {
      write(String(created), 'owner-memory');
      return link(existing, created);
    });

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('owner-memory');
    expect(fs.existsSync(owner('guest-adoption-staging'))).toBe(false);
  });

  it('copies onto drives without hard links, still never overwriting and still undoable', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('model-groups.json'), 'guest-groups');
    write(guest('provider-order-prefs.json'), 'guest-order');
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    write(owner('model-groups.json'), 'owner-groups');
    vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('fixture'), { code: 'EPERM' }));

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(owner('model-groups.json'), 'utf8')).toBe('owner-groups');
    expect(fs.readFileSync(owner('provider-order-prefs.json'), 'utf8')).toBe('guest-order');
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.readFileSync(owner('model-groups.json'), 'utf8')).toBe('owner-groups');
    expect(fs.existsSync(owner('provider-order-prefs.json'))).toBe(false);
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
    expect(fs.readFileSync(guest('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');
  });

  it('never undoes a file the account wrote itself on drives without hard links', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    vi.spyOn(fs.promises, 'link').mockImplementation(async (_existing, created) => {
      write(String(created), 'owner-memory');
      throw Object.assign(new Error('fixture'), { code: 'EOPNOTSUPP' });
    });

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('owner-memory');
  });

  it('redoes a copy a crash left half-written on drives without hard links', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('fixture'), { code: 'EPERM' }));

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    fs.truncateSync(owner('user-memory', 'user_role.md'), 'guest-'.length);
    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
  });

  it('redoes a copy a crash left empty before it was recorded on drives without hard links', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    const target = owner('user-memory', 'user_role.md');
    const stage = owner('guest-adoption-staging', 'crashed-stage');
    write(stage, 'guest-memory');
    write(target, '');
    write(
      owner('guest-adoption-copied-files.jsonl'),
      [JSON.stringify({ copy: target, stage }), JSON.stringify({ copy: target, stage, mode: 'creating' }), ''].join('\n'),
    );
    vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('fixture'), { code: 'EPERM' }));

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(target, 'utf8')).toBe('guest-memory');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('never undoes a file raced in with the same bytes on drives without hard links', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    vi.spyOn(fs.promises, 'link').mockImplementation(async (_existing, created) => {
      write(String(created), 'guest-');
      throw Object.assign(new Error('fixture'), { code: 'EPERM' });
    });

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-');

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-');
  });

  it('leaves nothing behind when a copy on a drive without hard links cannot be recorded', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');
    vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('fixture'), { code: 'EPERM' }));
    type Appender = { appendFile(data: string | Uint8Array, options?: unknown): Promise<void> };
    const probe = await fs.promises.open(path.join(userData, 'probe'), 'w');
    const handles = Object.getPrototypeOf(probe) as Appender;
    await probe.close();
    const append = handles.appendFile;
    vi.spyOn(handles, 'appendFile').mockImplementation(function (this: Appender, data, options) {
      if (String(data).includes('"mode":"copy"')) {
        return Promise.reject(Object.assign(new Error('fixture'), { code: 'ENOSPC' }));
      }
      return append.call(this, data, options);
    });

    await expect(
      copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false }),
    ).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(fs.existsSync(owner('user-memory', 'user_role.md'))).toBe(false);
  });

  it('brings each buddy’s own folder only when buddies are picked, and can undo it', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('bots', 'bot-1', 'SOUL.md'), 'guest-soul');
    write(guest('bots', 'bot-1', 'memories', 'USER.md'), 'guest-buddy-memory');
    write(guest('bots', 'bot-1', 'skills', 'notes', 'SKILL.md'), 'guest-buddy-skill');
    write(guest('bots', 'bot-1', 'workspace', 'draft.md'), 'guest-buddy-file');
    write(guest('bots', 'bot-1', 'workbench.json'), '{}');
    write(guest('bots', 'bot-1', 'SOUL.md.tmp-41-2'), 'partial');
    write(guest('bots', 'bot-1.migrating-41-3', 'SOUL.md'), 'staging');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: true, memory: true, partners: false });
    expect(fs.existsSync(owner('bots'))).toBe(false);

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: false, partners: true });
    expect(fs.readFileSync(owner('bots', 'bot-1', 'SOUL.md'), 'utf8')).toBe('guest-soul');
    expect(fs.readFileSync(owner('bots', 'bot-1', 'memories', 'USER.md'), 'utf8')).toBe('guest-buddy-memory');
    expect(fs.readFileSync(owner('bots', 'bot-1', 'skills', 'notes', 'SKILL.md'), 'utf8')).toBe('guest-buddy-skill');
    expect(fs.readFileSync(owner('bots', 'bot-1', 'workspace', 'draft.md'), 'utf8')).toBe('guest-buddy-file');
    expect(fs.existsSync(owner('bots', 'bot-1', 'workbench.json'))).toBe(true);
    expect(fs.existsSync(owner('bots', 'bot-1', 'SOUL.md.tmp-41-2'))).toBe(false);
    expect(fs.existsSync(owner('bots', 'bot-1.migrating-41-3'))).toBe(false);

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(owner('bots', 'bot-1', 'SOUL.md'))).toBe(false);
    expect(fs.existsSync(owner('bots', 'bot-1', 'workspace', 'draft.md'))).toBe(false);
    expect(fs.readFileSync(guest('bots', 'bot-1', 'SOUL.md'), 'utf8')).toBe('guest-soul');
  });

  it('copies a buddy workspace with lockfiles, empty directories and owner-local metadata', async () => {
    const userData = root();
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'buddy');
    const owner = ownerScopedPath(userData, 'owner-a', 'bots', 'buddy');
    write(path.join(guest, 'yarn.lock'), 'dependencies');
    fs.mkdirSync(path.join(guest, '.git', 'objects'), { recursive: true });
    const metadata = { directories: [{ path: guest }, { path: guest + '-external' }, { path: guest, deviceId: 'remote' }] };
    write(path.join(guest, 'workbench.json'), JSON.stringify(metadata));
    fs.chmodSync(path.join(guest, 'workbench.json'), 0o444);

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: true, memory: true, partners: true });

    expect(fs.existsSync(path.join(owner, 'yarn.lock'))).toBe(true);
    expect(fs.readdirSync(path.join(owner, '.git', 'objects'))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(owner, 'workbench.json'), 'utf8'))).toEqual({
      directories: [{ path: owner }, ...metadata.directories.slice(1)],
    });
    expect(JSON.parse(fs.readFileSync(path.join(guest, 'workbench.json'), 'utf8'))).toEqual(metadata);

    await discardGuestOwnerFileCopies(userData, 'owner-a');
    expect(fs.existsSync(owner)).toBe(false);
  });

  it('does not rewrite symlinked workspace paths or nested links inside a copied buddy folder', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    const external = path.join(userData, 'external-moved');
    const nestedExternal = path.join(userData, 'external-nested');
    fs.mkdirSync(external, { recursive: true });
    fs.mkdirSync(nestedExternal, { recursive: true });
    const movedWorkspace = guest('bots', 'bot-1', 'workspace');
    const movedKey = `local:${movedWorkspace.replaceAll(path.sep, '/')}`;
    const movedMemory = guest('maker-memory', memoryScopeDirName(movedWorkspace));
    write(guest('bots', 'bot-1', 'SOUL.md'), 'soul-1');
    fs.symlinkSync(external, movedWorkspace, 'junction');
    write(guest('bots', 'bot-1', 'workbench.json'), JSON.stringify({
      directories: [{ path: guest('bots', 'bot-1') }, { path: movedWorkspace }],
    }));
    write(guest('bots', 'bot-2', 'workspace', 'keep.txt'), 'kept');
    fs.symlinkSync(nestedExternal, guest('bots', 'bot-2', 'workspace', 'linked'), 'junction');
    write(guest('bots', 'bot-2', 'workbench.json'), JSON.stringify({
      directories: [{ path: guest('bots', 'bot-2', 'workspace') }, { path: guest('bots', 'bot-2', 'workspace', 'linked') }],
    }));
    write(guest('bots', 'bot-3', 'workspace', 'source.txt'), 'source');
    write(owner('bots', 'bot-3', 'workspace'), 'existing-file');
    write(guest('project-icons.json'), JSON.stringify({
      icons: {
        [movedKey]: 'folder',
        [`local:${guest('bots', 'bot-1').replaceAll(path.sep, '/')}`]: 'bot',
      },
    }));
    write(guest('project-directories.json'), JSON.stringify({
      directoryIdentities: {
        [movedKey]: [{ path: movedWorkspace, ino: '1' }],
        [`local:${guest('bots', 'bot-1').replaceAll(path.sep, '/')}`]: [{ path: guest('bots', 'bot-1'), ino: '2' }],
      },
    }));
    write(path.join(movedMemory, 'meta.json'), JSON.stringify({ absPath: movedWorkspace }));
    write(path.join(movedMemory, 'project_notes.md'), 'moved memory');

    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: true, memory: true, partners: true,
    });
    const map = guestAdoptionPathMapper(workspaces);

    expect(fs.existsSync(owner('bots', 'bot-1', 'workspace'))).toBe(false);
    expect(fs.existsSync(owner('bots', 'bot-2', 'workspace', 'linked'))).toBe(false);
    expect(fs.readFileSync(owner('bots', 'bot-3', 'workspace'), 'utf8')).toBe('existing-file');
    expect(map(movedWorkspace)).toBe(movedWorkspace);
    expect(map(path.join(movedWorkspace, 'sub', 'file.ts'))).toBe(path.join(movedWorkspace, 'sub', 'file.ts'));
    expect(map(movedKey)).toBe(movedKey);
    expect(map(`project:${movedKey}`)).toBe(`project:${movedKey}`);
    expect(map(guest('bots', 'bot-1'))).toBe(owner('bots', 'bot-1'));
    expect(map(guest('bots', 'bot-1', 'SOUL.md'))).toBe(owner('bots', 'bot-1', 'SOUL.md'));
    expect(map(guest('bots', 'bot-1', 'workspace2'))).toBe(owner('bots', 'bot-1', 'workspace2'));
    expect(map(guest('bots', 'bot-2', 'workspace'))).toBe(owner('bots', 'bot-2', 'workspace'));
    expect(map(guest('bots', 'bot-2', 'workspace', 'linked'))).toBe(guest('bots', 'bot-2', 'workspace', 'linked'));
    expect(map(guest('bots', 'bot-2', 'workspace', 'linked', 'child.ts'))).toBe(
      guest('bots', 'bot-2', 'workspace', 'linked', 'child.ts'),
    );
    expect(map(guest('bots', 'bot-3', 'workspace'))).toBe(guest('bots', 'bot-3', 'workspace'));
    expect(JSON.parse(fs.readFileSync(owner('bots', 'bot-1', 'workbench.json'), 'utf8'))).toEqual({
      directories: [{ path: owner('bots', 'bot-1') }, { path: movedWorkspace }],
    });
    expect(JSON.parse(fs.readFileSync(owner('bots', 'bot-2', 'workbench.json'), 'utf8'))).toEqual({
      directories: [{ path: owner('bots', 'bot-2', 'workspace') }, { path: guest('bots', 'bot-2', 'workspace', 'linked') }],
    });
    expect(JSON.parse(fs.readFileSync(owner('project-icons.json'), 'utf8'))).toEqual({
      icons: {
        [movedKey]: 'folder',
        [`local:${owner('bots', 'bot-1').replaceAll(path.sep, '/')}`]: 'bot',
      },
    });
    expect(JSON.parse(fs.readFileSync(owner('project-directories.json'), 'utf8'))).toEqual({
      directoryIdentities: {
        [movedKey]: [{ path: movedWorkspace, ino: '1' }],
      },
    });
    expect(JSON.parse(fs.readFileSync(owner('maker-memory', memoryScopeDirName(movedWorkspace), 'meta.json'), 'utf8'))).toEqual({
      absPath: movedWorkspace,
    });
    expect(fs.readFileSync(owner('maker-memory', memoryScopeDirName(movedWorkspace), 'project_notes.md'), 'utf8')).toBe(
      'moved memory',
    );
  });

  it('keeps copied files once the adoption finishes', async () => {
    const userData = root();
    const guest = (...parts: string[]) => ownerScopedPath(userData, 'local-v1', ...parts);
    const owner = (...parts: string[]) => ownerScopedPath(userData, 'owner-a', ...parts);
    write(guest('user-memory', 'user_role.md'), 'guest-memory');

    await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', { projects: false, memory: true, partners: false });
    await forgetGuestOwnerFileCopies(userData, 'owner-a');
    await discardGuestOwnerFileCopies(userData, 'owner-a');

    expect(fs.readFileSync(owner('user-memory', 'user_role.md'), 'utf8')).toBe('guest-memory');
    expect(fs.existsSync(owner('guest-adoption-copied-files.jsonl'))).toBe(false);
    expect(fs.existsSync(owner('guest-adoption-staging'))).toBe(false);
  });
});
