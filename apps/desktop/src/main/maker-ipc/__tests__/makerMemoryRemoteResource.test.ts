import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_PROTOCOL_VERSION, sharedTaskGuestPeer } from '@cindy/device-link';
import {
  DEFAULT_MEMORY_CONFIG,
  MemoryStorage,
  USER_MEMORY_SCOPE_KEY,
  type MakerMemoryStore,
} from '@cindy/maker-core';
import {
  MAKER_MEMORY_CHANGED,
  MAKER_MEMORY_REMOTE_ACTION,
  MAKER_MEMORY_REMOTE_COLLECTION_ID,
  parseMakerMemoryRemoteEnvelope,
  type MakerMemoryRemoteDetail,
  type MakerMemoryRemoteReadResult,
} from '@cindy/maker-shared/maker-memory-remote';

import { createMakerMemoryEntriesService } from '../makerMemoryEntriesService.js';
import { createMakerMemoryRemoteProvider } from '../makerMemoryRemoteResource.js';

const CLIENT = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] };
const PROJECT_KEY = '/repo/cindy';

let rootDir = '';
let userStorage: MemoryStorage;
let projectStorage: MemoryStorage;

function wrapStore(storage: MemoryStorage): MakerMemoryStore {
  return {
    list: () => storage.list(),
    read: (filename: string) => storage.read(filename),
    update: (...args: Parameters<MemoryStorage['update']>) => storage.update(...args),
    delete: (...args: Parameters<MemoryStorage['delete']>) => storage.delete(...args),
    search: vi.fn(async () => []),
  } as unknown as MakerMemoryStore;
}

function createFixture() {
  const userStore = wrapStore(userStorage);
  const projectStore = wrapStore(projectStorage);
  const service = createMakerMemoryEntriesService({
    getManager: () => ({
      listSharedUserMemories: async () => [],
      setUserMemorySharing: async () => [],
      listScopes: async () => [
        { scopeKey: USER_MEMORY_SCOPE_KEY, kind: 'user' as const, count: (await userStorage.list()).length },
        { scopeKey: PROJECT_KEY, kind: 'project' as const, count: (await projectStorage.list()).length },
      ],
      getStore: async (scopeKey: string) => {
        if (scopeKey === USER_MEMORY_SCOPE_KEY) return userStore;
        if (scopeKey === PROJECT_KEY) return projectStore;
        throw new Error(`unexpected scope ${scopeKey}`);
      },
    }),
    resolveTaskScopeKey: async (workingDir) => (workingDir.startsWith(PROJECT_KEY) ? PROJECT_KEY : null),
    captureOwner: () => ({ assertCurrent: () => {} }),
  });
  return createMakerMemoryRemoteProvider(() => service);
}

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-maker-memory-remote-'));
  const userDir = path.join(rootDir, 'user');
  const projectDir = path.join(rootDir, 'project');
  await fs.mkdir(userDir, { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });
  userStorage = new MemoryStorage(userDir, DEFAULT_MEMORY_CONFIG);
  projectStorage = new MemoryStorage(projectDir, DEFAULT_MEMORY_CONFIG);
  await userStorage.write({
    type: 'feedback',
    name: 'pr-pref',
    title: 'PR Follow-up Preference',
    description: 'Prefer concise PR updates',
    body: 'Keep PR follow-ups brief and factual.',
  });
  await projectStorage.write({
    type: 'project',
    name: 'repo-rule',
    title: 'Repo Rule',
    description: 'Use pnpm in this repository',
    body: 'Always run pnpm instead of npm in this repo.',
  });
});

afterEach(async () => {
  if (rootDir) await fs.rm(rootDir, { recursive: true, force: true });
});

describe('makerMemoryRemoteResource', () => {
  it('reads user and project memories by receipt target, updates with conflict checks, and deletes', async () => {
    const provider = createFixture();
    const assertWrite = vi.fn();

    const userRes = await provider.invoke!(
      { controllerDeviceId: 'macbook-pro', assertWrite },
      {
        client: CLIENT,
        collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
        actionId: MAKER_MEMORY_REMOTE_ACTION.READ,
        input: { scope: 'user', filename: 'feedback_pr-pref.md' },
      },
    );
    const userEnvelope = parseMakerMemoryRemoteEnvelope<MakerMemoryRemoteReadResult>(userRes.result);
    expect(userEnvelope?.ok).toBe(true);
    if (!userEnvelope?.ok) throw new Error('expected ok');
    expect(userEnvelope.value.scopeKey).toBe(USER_MEMORY_SCOPE_KEY);
    expect(userEnvelope.value.scope?.kind).toBe('user');
    expect(userEnvelope.value.detail.body).toBe('Keep PR follow-ups brief and factual.');
    expect(assertWrite).not.toHaveBeenCalled();

    const projectRes = await provider.invoke!(
      { controllerDeviceId: 'macbook-pro', assertWrite },
      {
        client: CLIENT,
        collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
        actionId: MAKER_MEMORY_REMOTE_ACTION.READ,
        input: {
          scope: 'project',
          task: { workingDir: '/repo/cindy/apps/desktop' },
          filename: 'project_repo-rule.md',
        },
      },
    );
    const projectEnvelope = parseMakerMemoryRemoteEnvelope<MakerMemoryRemoteReadResult>(projectRes.result);
    expect(projectEnvelope?.ok).toBe(true);
    if (!projectEnvelope?.ok) throw new Error('expected ok');
    expect(projectEnvelope.value.scopeKey).toBe(PROJECT_KEY);
    expect(projectEnvelope.value.detail.title).toBe('Repo Rule');

    const updateRes = await provider.invoke!(
      { controllerDeviceId: 'macbook-pro', assertWrite },
      {
        client: CLIENT,
        collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
        actionId: MAKER_MEMORY_REMOTE_ACTION.UPDATE,
        input: {
          scopeKey: USER_MEMORY_SCOPE_KEY,
          filename: 'feedback_pr-pref.md',
          title: 'Updated PR Preference',
          body: 'Updated body from remote Mac.',
          expectedUpdatedAt: userEnvelope.value.detail.updatedAt,
        },
      },
    );
    const updateEnvelope = parseMakerMemoryRemoteEnvelope<MakerMemoryRemoteDetail>(updateRes.result);
    expect(updateEnvelope?.ok).toBe(true);
    if (!updateEnvelope?.ok) throw new Error('expected ok');
    expect(updateEnvelope.value.title).toBe('Updated PR Preference');
    expect(updateEnvelope.value.body).toBe('Updated body from remote Mac.');
    expect(assertWrite).toHaveBeenCalledTimes(2);

    const staleRes = await provider.invoke!(
      { controllerDeviceId: 'macbook-pro', assertWrite },
      {
        client: CLIENT,
        collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
        actionId: MAKER_MEMORY_REMOTE_ACTION.UPDATE,
        input: {
          scopeKey: USER_MEMORY_SCOPE_KEY,
          filename: 'feedback_pr-pref.md',
          title: 'Stale Write',
          body: 'Should conflict.',
          expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        },
      },
    );
    const staleEnvelope = parseMakerMemoryRemoteEnvelope<MakerMemoryRemoteDetail>(staleRes.result);
    expect(staleEnvelope).toEqual({
      ok: false,
      code: 'PRECONDITION_FAILED',
      message: MAKER_MEMORY_CHANGED,
    });

    const deleteRes = await provider.invoke!(
      { controllerDeviceId: 'macbook-pro', assertWrite },
      {
        client: CLIENT,
        collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
        actionId: MAKER_MEMORY_REMOTE_ACTION.DELETE,
        input: {
          scopeKey: USER_MEMORY_SCOPE_KEY,
          filename: 'feedback_pr-pref.md',
          expectedUpdatedAt: updateEnvelope.value.updatedAt,
        },
      },
    );
    expect(parseMakerMemoryRemoteEnvelope(deleteRes.result)).toEqual({
      ok: true,
      value: { deleted: true },
    });

    const missingRes = await provider.invoke!(
      { controllerDeviceId: 'macbook-pro' },
      {
        client: CLIENT,
        collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
        actionId: MAKER_MEMORY_REMOTE_ACTION.READ,
        input: { scope: 'user', filename: 'feedback_pr-pref.md' },
      },
    );
    const missingEnvelope = parseMakerMemoryRemoteEnvelope(missingRes.result);
    expect(missingEnvelope?.ok).toBe(false);
    if (!missingEnvelope || missingEnvelope.ok) throw new Error('expected error envelope');
    expect(missingEnvelope.code).toBe('NOT_FOUND');
  });

  it('rejects shared task guest peers on list and invoke', async () => {
    const provider = createFixture();
    const guestPeer = sharedTaskGuestPeer('shared-task-1', 'guest-user-1', 'a'.repeat(64));

    await expect(
      provider.list(
        { controllerDeviceId: guestPeer },
        { client: CLIENT, collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID },
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    await expect(
      provider.invoke!(
        { controllerDeviceId: guestPeer },
        {
          client: CLIENT,
          collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
          actionId: MAKER_MEMORY_REMOTE_ACTION.READ,
          input: { scope: 'user', filename: 'feedback_pr-pref.md' },
        },
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });
});
