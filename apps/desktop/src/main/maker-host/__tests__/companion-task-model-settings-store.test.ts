import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { readCompanionTaskModel, recoverCompanionTaskModel, writeCompanionTaskModel } from '../companion-task-model-settings-store.js';

const scope = vi.hoisted(() => ({ root: '', owner: '' }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => scope.owner,
  ownerScopedUserDataPath: (name: string) => path.join(scope.root, scope.owner, name),
}));
vi.mock('../logger-adapter.js', () => ({ desktopMakerLogger: { child: () => ({ info() {}, warn() {} }) } }));

const route = { agentKind: 'codex', model: 'execution', providerId: 'second-connection', effort: 'high' } as const;

beforeEach(() => {
  scope.root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-task-model-'));
  scope.owner = 'one';
});

afterEach(() => {
  fs.rmSync(scope.root, { recursive: true, force: true });
});

it('retains the whole route for the owner who set it and rejects a stale owner write', async () => {
  const owner = scope.owner;
  const assertOwner = () => { if (scope.owner !== owner) throw new Error('owner changed'); };
  expect(readCompanionTaskModel()).toBeNull();
  await writeCompanionTaskModel(route, assertOwner);
  scope.owner = 'two';
  expect(readCompanionTaskModel()).toBeNull();
  await expect(writeCompanionTaskModel(route, assertOwner)).rejects.toThrow('owner changed');
  expect(readCompanionTaskModel()).toBeNull();
  scope.owner = 'one';
  expect(readCompanionTaskModel()).toEqual(route);
  await writeCompanionTaskModel(null, assertOwner);
  scope.owner = 'two';
  expect(readCompanionTaskModel()).toBeNull();
  scope.owner = 'one';
  expect(readCompanionTaskModel()).toBeNull();
});

it.each([
  ['invalid JSON', '{"route":'],
  ['invalid route', '{"route":{"agentKind":"pi","model":"example"}}'],
  ['invalid root', '[]'],
])('preserves bytes for %s and resumes inheritance only after explicit recovery', async (_label, input) => {
  const directory = path.join(scope.root, scope.owner);
  const name = 'companion-task-model.json';
  const file = path.join(directory, name);
  fs.mkdirSync(directory);
  fs.writeFileSync(file, input);

  expect(() => readCompanionTaskModel()).toThrow('could not be read');
  await expect(writeCompanionTaskModel(null, () => {})).rejects.toThrow('refusing to overwrite');
  expect(fs.readFileSync(file, 'utf8')).toBe(input);
  expect(fs.readdirSync(directory)).toEqual([name]);

  await expect(recoverCompanionTaskModel(() => {})).resolves.toBeNull();
  const archived = fs.readdirSync(directory).filter(entry => entry.startsWith(`${name}.corrupt-`));
  expect(archived).toHaveLength(1);
  expect(fs.readFileSync(path.join(directory, archived[0]!, name), 'utf8')).toBe(input);
  expect(readCompanionTaskModel()).toBeNull();
  await expect(writeCompanionTaskModel(route, () => {})).resolves.toEqual(route);
  expect(fs.readFileSync(path.join(directory, archived[0]!, name), 'utf8')).toBe(input);
});

it('does not archive or clear a preference repaired before the user presses recover', async () => {
  const directory = path.join(scope.root, scope.owner);
  const name = 'companion-task-model.json';
  const file = path.join(directory, name);
  fs.mkdirSync(directory);
  fs.writeFileSync(file, '{');
  expect(() => readCompanionTaskModel()).toThrow('could not be read');
  fs.writeFileSync(file, JSON.stringify({ route }));

  await expect(recoverCompanionTaskModel(() => {})).resolves.toEqual(route);
  expect(fs.readdirSync(directory)).toEqual([name]);
  expect(readCompanionTaskModel()).toEqual(route);
});

it('does not move a file that cannot be safely inspected or when the owner stamp is stale', async () => {
  const directory = path.join(scope.root, scope.owner);
  const file = path.join(directory, 'companion-task-model.json');
  const oversized = 'x'.repeat(5_000);
  fs.mkdirSync(directory);
  fs.writeFileSync(file, oversized);
  await expect(recoverCompanionTaskModel(() => {})).rejects.toThrow('cannot be recovered automatically');
  expect(fs.readFileSync(file, 'utf8')).toBe(oversized);

  fs.writeFileSync(file, '{');
  await expect(recoverCompanionTaskModel(() => { throw new Error('owner changed'); })).rejects.toThrow('owner changed');
  expect(fs.readFileSync(file, 'utf8')).toBe('{');
  expect(fs.readdirSync(directory)).toEqual(['companion-task-model.json']);
});
