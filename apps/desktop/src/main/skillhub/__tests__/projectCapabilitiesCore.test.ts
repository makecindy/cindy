import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { createProjectSkills, matchesPrimaryCheckout, resolveProjectSelection } from '../projectCapabilitiesCore';
import { readDisabledSkillPaths } from '../activationPreferences';
import type { Skill } from '../scanner';

const state = vi.hoisted(() => ({ roots: [] as ProjectRootIdentity[], client: {}, version: {} }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => state.client }));
vi.mock('../../localDb/ipc/recentWorkdirsCore.js', () => ({
  registrationGeneration: () => state.version, listRegisteredProjectPaths: async () => state.roots.map(root => root.path),
}));
vi.mock('../../projectDirectoryStore.js', () => ({
  readAtResourceRootGrants: () => state.roots.map(root => ({ root, project: root.path })),
}));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'one', ownerScopedUserDataPath: () => base }));
vi.mock('../../maker-host/logger-adapter.js', () => ({ desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) } }));
vi.mock('../../logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
let base: string;
let a: string;
beforeEach(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-skills-')));
  configureUserDataDir(base);
  configureAppDataDir(base);
  a = path.join(base, 'a');
  fs.mkdirSync(a);
  state.roots = [await captureProjectRoot(a)];
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

it('accepts an unregistered native pick only for the exact selected directory', async () => {
  const first = state.roots[0];
  state.roots = [];
  await expect(resolveProjectSelection(a, () => {})).rejects.toThrow();
  const target = await resolveProjectSelection(a, () => {}, first);
  expect(target.projectRoot).toBe(a);
  const b = path.join(base, 'b');
  fs.mkdirSync(b);
  await expect(resolveProjectSelection(b, () => {}, first)).rejects.toThrow();
  fs.renameSync(a, a + '-old');
  fs.mkdirSync(a);
  expect(target.check).toThrow();
  await expect(resolveProjectSelection(a, () => {}, first)).rejects.toThrow();
});

it('does not authorize a child by a worktree-shaped path alone', async () => {
  const fake = path.join(a, '.worktrees', 'unselected');
  fs.mkdirSync(fake, { recursive: true });
  await expect(resolveProjectSelection(fake, () => {})).rejects.toThrow();
});

it('normalizes Windows Git output without accepting different primary repositories', () => {
  const matches = (common: string, top: string) => matchesPrimaryCheckout('C:/repo/.git', common, top,
    'c:\\repo\\.git', 'C:\\repo', path.win32.relative);
  expect(matches('C:/repo/.git', 'C:/repo')).toBe(true);
  expect(matches('C:/other/.git', 'C:/repo')).toBe(false);
  expect(matches('C:/repo/.git', 'D:/repo')).toBe(false);
});

it.each(['separate', 'submodule'])('keeps a registered %s gitfile checkout independent', async kind => {
  const gitDir = kind === 'separate' ? path.join(base, 'metadata') : path.join(base, '.git', 'modules', 'child');
  fs.mkdirSync(path.dirname(gitDir), { recursive: true });
  execFileSync('git', ['init', '-q', '--separate-git-dir', gitDir, a]);
  const target = await resolveProjectSelection(a, () => {});
  expect(target.projectRoot).toBe(a);
  target.check();
  fs.writeFileSync(path.join(a, '.git'), 'gitdir: changed\n');
  expect(target.check).toThrow();
});

it('requires an independently selected primary for an external Git checkout', async () => {
  const w = path.join(base, 'checkout');
  const git = (...args: string[]) => execFileSync('git', ['-C', a, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'fixture', '--allow-empty');
  git('worktree', 'add', '--detach', w, 'HEAD');
  const primary = state.roots[0];
  state.roots = [await captureProjectRoot(w)];
  await expect(resolveProjectSelection(w, () => {})).rejects.toThrow();
  state.roots.push(primary);
  const target = await resolveProjectSelection(w, () => {});
  expect(target).toMatchObject({ workingDir: w, projectRoot: a });
  const prefs = await import('../../cindy-brain/ghostWorkdirPrefs');
  expect(prefs.verifiedCheckoutFor(w)?.projectRoot).toBe(a);
  state.version = {};
  expect(target.check).toThrow();
});

it('binds the switch to the selected document, account generation and scanned entity', async () => {
  const source = path.join(base, 'fixture');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'SKILL.md'), 'test');
  const skill: Skill = { id: 'fixture', absolutePath: source, discoveredPath: source, mdPath: path.join(source, 'SKILL.md'),
    files: [], linkedEngines: [], name: 'fixture', scope: 'global', kind: 'skill', engine: 'pi', urlKey: 'fixture', registryEntry: null };
  const service = createProjectSkills({ managedRoots: () => [], scan: async () => ({ skills: [skill], sources: [] }) });
  let owner = 'local';
  const caller = { document: 'one', owner: 'local', check: () => {
    if (owner !== 'local') throw new Error('Account changed');
  } };
  const request = { directory: a, view: 'settings' };
  const list = await service.list(caller, request);
  expect(JSON.stringify(list)).not.toContain(base);
  const update = { contextId: list.contextId, id: list.skills[0].id, disabled: true };
  await expect(service.set({ ...caller, document: 'other' }, update)).rejects.toThrow();
  await expect(service.set(caller, { ...update, id: 'not-scanned' })).rejects.toThrow();
  owner = 'other';
  await expect(service.set(caller, update)).rejects.toThrow();
  owner = 'local';
  expect(readDisabledSkillPaths([], a)).toEqual([]);
  await service.set(caller, update);
  expect(readDisabledSkillPaths([], a)).toContain(source);
  expect(readDisabledSkillPaths([])).toEqual([]);
  await service.list(caller, request);
  await expect(service.set(caller, { ...update, disabled: false })).rejects.toThrow();
  const next = await service.list(caller, request);
  fs.renameSync(source, source + '-original');
  fs.mkdirSync(source);
  await expect(service.set(caller, { ...update, contextId: next.contextId, disabled: false })).rejects.toThrow();
});
