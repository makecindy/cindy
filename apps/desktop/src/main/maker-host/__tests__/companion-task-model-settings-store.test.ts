import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { readCompanionTaskModel, writeCompanionTaskModel } from '../companion-task-model-settings-store.js';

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
