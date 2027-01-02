import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataOwnerStorageKey } from '../../dataOwnerPath';
import { modelGroupCandidateKey } from '../../../shared/modelGroups';
import {
  readRuntimePluginSettings,
  readTaskRuntimePluginSettings,
  writeRuntimePluginSettings,
} from '../../maker-host/runtime-plugin-settings';
import {
  bindModelGroupSession,
  peekModelGroupSessionBinding,
  projectModelGroupSessionListBinding,
} from '../../model-groups/sessionBindings';
import {
  readModelGroupsConfigForSelected,
  writeModelGroupsConfig,
} from '../../model-groups/store';
import { configureOwnerContext, ownerScopedPath } from '../../ownerContext';
import {
  invalidateSyncBatchKey,
  isInSyncReadBatch,
  readInSyncBatch,
  withSyncReadBatch,
} from '../../readBatchScope';
import {
  readTaskMoveState,
  resetTaskMoveFenceForTest,
} from '../../task-migration/moveFence';
import { configureUserDataDir } from '../../userDataPath';
import { readRemoteTaskPage } from '../ipc/remoteTaskPage';
import { setSessionRuntimeProjector } from '../mapper';
import type { sessions } from '../schema';
import {
  flattenSessionReadRow,
  projectSessionListRows,
  projectSessionReadResult,
  type SessionListRow,
} from '../sessionQueries';

type SessionSelect = typeof sessions.$inferSelect;

function makeListRow(id: string, overrides: Partial<SessionSelect> = {}): SessionListRow {
  const session = {
    id,
    title: `Task ${id}`,
    workingDir: '/workspace',
    projectDir: null,
    workspaceKind: 'project',
    model: 'gpt-5',
    effort: '',
    permissionMode: 'default',
    providerId: 'openai',
    status: 'active',
    sdkSessionId: null,
    totalTokenUsage: null,
    totalCostUsd: 0,
    totalCostUsdIsApproximate: false,
    totalCostAmount: 0,
    totalCostCurrency: null,
    totalCostIsApproximate: false,
    contextTokens: null,
    contextWindow: null,
    fastMode: false,
    planModeEnabled: false,
    clearedAt: null,
    pinnedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    archivedAt: null,
    inboxHandledAt: null,
    hiddenAt: null,
    notificationsMuted: false,
    userSendAt: null,
    lastActivityAt: 1000,
    agentKind: 'codex',
    source: 'desktop',
    sideChatPromoted: false,
    imChannel: null,
    imBotContextId: null,
    imUserId: null,
    feishuBotAppId: null,
    feishuOpenId: null,
    orcaRole: null,
    parentSessionId: null,
    forkedAtMessageId: null,
    worktreePath: null,
    usedProjectContext: false,
    extraDirs: null,
    writableDirs: null,
    remoteHostId: null,
    agentDeviceId: null,
    orcaRemoteLead: null,
    createdBySession: null,
    activeTurnStartedAt: null,
    lastTurnEndedAt: null,
    lastTurnInboxPolicy: null,
    scheduledModelBaseline: null,
    pendingModelChoice: null,
    listPreview: `Plain preview ${id}`,
    listPreviewRole: 'assistant',
    listMessageCount: 1,
    summary: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  } as SessionSelect;

  return {
    session,
    messageCount: 1,
    latestMessageExtract: null,
    latestMessageRole: 'assistant',
    tagsJson: '[]',
  };
}

describe('session list batch projection', () => {
  let rootDir = '';
  let activeOwner: string | null = 'owner-batch-test';
  let generation = 1;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-batch-proj-'));
    activeOwner = 'owner-batch-test';
    generation = 1;
    configureUserDataDir(rootDir);
    configureOwnerContext({
      read: () => ({
        dataOwnerId: activeOwner,
        generation,
        boundaryPending: false,
      }),
      fallbackBaseDir: () => rootDir,
    });
    resetTaskMoveFenceForTest();
    setSessionRuntimeProjector(null);
  });

  afterEach(() => {
    setSessionRuntimeProjector(null);
    resetTaskMoveFenceForTest();
    vi.restoreAllMocks();
    if (rootDir) fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('memoizes dataOwnerStorageKey and preserves exact SHA-256 prefixes across cache eviction', () => {
    const owner = `memo-owner-${Date.now()}`;
    const expected = crypto.createHash('sha256').update(owner).digest('hex').slice(0, 20);
    const hashSpy = vi.spyOn(crypto, 'createHash');

    expect(dataOwnerStorageKey(owner)).toBe(expected);
    expect(dataOwnerStorageKey(owner)).toBe(expected);
    expect(dataOwnerStorageKey(owner)).toBe(expected);
    expect(hashSpy).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 80; i++) {
      const id = `evict-owner-${Date.now()}-${i}`;
      const digest = dataOwnerStorageKey(id);
      expect(digest).toMatch(/^[0-9a-f]{20}$/);
    }
    expect(dataOwnerStorageKey(owner)).toBe(expected);
  });

  it('supports nested readBatchScope, explicit invalidation, and exception cleanup', () => {
    const key = Symbol('batchTest');
    let calls = 0;
    const loader = () => ++calls;

    expect(isInSyncReadBatch()).toBe(false);
    expect(readInSyncBatch(key, loader)).toBe(1);
    expect(readInSyncBatch(key, loader)).toBe(2);

    const inside = withSyncReadBatch(() => {
      expect(isInSyncReadBatch()).toBe(true);
      const first = readInSyncBatch(key, loader);
      const nested = withSyncReadBatch(() => readInSyncBatch(key, loader));
      invalidateSyncBatchKey(key);
      const afterInvalidate = readInSyncBatch(key, loader);
      return { first, nested, afterInvalidate };
    });

    expect(inside).toEqual({ first: 3, nested: 3, afterInvalidate: 4 });
    expect(isInSyncReadBatch()).toBe(false);

    expect(() =>
      withSyncReadBatch(() => {
        expect(isInSyncReadBatch()).toBe(true);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(isInSyncReadBatch()).toBe(false);
  });

  it('stats task-copies/records and model-groups.json at most once across a 100-row batch', async () => {
    writeModelGroupsConfig({
      routes: [
        {
          id: 'route-1',
          name: 'Fast Route',
          strategy: 'order',
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5' }],
        },
      ],
    });
    const pickedKey = modelGroupCandidateKey({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-5',
    });
    expect(
      bindModelGroupSession(
        'session-0',
        { type: 'route', id: 'route-1' },
        pickedKey,
        1000,
      ),
    ).toBe(true);
    await writeRuntimePluginSettings('session-1', {
      'will-search-memory': [{ pluginId: 'plugin-a', onFailure: 'allow' }],
    });

    setSessionRuntimeProjector((session) => {
      const binding = peekModelGroupSessionBinding(session.id);
      const modelGroup = binding
        ? projectModelGroupSessionListBinding({
            binding,
            config: readModelGroupsConfigForSelected(),
            current: session,
            readTaskAccount: () => undefined,
          })
        : undefined;
      return {
        runtimePluginsSelected: !!readTaskRuntimePluginSettings(session.id),
        ...(modelGroup?.modelGroupBinding ? modelGroup : {}),
      };
    });

    const rows = Array.from({ length: 100 }, (_, i) => makeListRow(`session-${i}`));
    const statSpy = vi.spyOn(fs, 'statSync');

    const mapped = projectSessionListRows(rows);
    expect(mapped).toHaveLength(100);
    expect(mapped[0]?.modelGroupBinding?.routeName).toBe('Fast Route');
    expect(mapped[1]?.runtimePluginsSelected).toBe(true);
    expect(mapped[2]?.runtimePluginsSelected).toBe(false);
    expect(mapped[2]?.modelGroupBinding).toBeUndefined();

    const moveStats = statSpy.mock.calls.filter(([target]) =>
      String(target).endsWith(path.join('task-copies', 'records')),
    );
    const modelGroupStats = statSpy.mock.calls.filter(([target]) =>
      String(target).endsWith('model-groups.json'),
    );
    expect(moveStats.length).toBe(1);
    expect(modelGroupStats.length).toBe(1);

    const direct = rows.slice(0, 5).map((row) => projectSessionReadResult(flattenSessionReadRow(row)));
    expect(mapped.slice(0, 5)).toEqual(direct);
  });

  it('reuses one moveFence snapshot for moved tasks and observes disk writes on subsequent calls', () => {
    const recordsDir = path.join(ownerScopedPath('task-copies'), 'records');
    fs.mkdirSync(recordsDir, { recursive: true });
    fs.writeFileSync(
      path.join(recordsDir, 'session-3.json'),
      JSON.stringify({
        kind: 'outgoing',
        id: 'move-1',
        sessionId: 'session-3',
        sourceDeviceId: 'dev-a',
        targetDeviceId: 'dev-b',
        targetDeviceName: 'Studio',
        targetSessionId: 'moved-3',
        targetProject: null,
        workingDir: '/workspace',
        stage: 'complete',
        move: true,
      }),
    );

    const rows = Array.from({ length: 50 }, (_, i) => makeListRow(`session-${i}`));
    const statSpy = vi.spyOn(fs, 'statSync');
    const first = projectSessionListRows(rows);

    expect(first[3]?.taskMove).toEqual({
      state: 'moved',
      deviceId: 'dev-b',
      deviceName: 'Studio',
      sessionId: 'moved-3',
    });
    expect(first[0]?.taskMove).toBeUndefined();

    const moveStats = statSpy.mock.calls.filter(([target]) =>
      String(target).endsWith(path.join('task-copies', 'records')),
    );
    expect(moveStats.length).toBe(1);

    fs.writeFileSync(
      path.join(recordsDir, 'session-3.json'),
      JSON.stringify({
        kind: 'outgoing',
        id: 'move-1',
        sessionId: 'session-3',
        sourceDeviceId: 'dev-a',
        targetDeviceId: 'dev-b',
        targetSessionId: 'moved-3',
        targetProject: null,
        workingDir: '/workspace',
        stage: 'cancelled',
        move: true,
      }),
    );
    const bumped = new Date(Date.now() + 5_000);
    fs.utimesSync(recordsDir, bumped, bumped);

    expect(readTaskMoveState('session-3')).toBeNull();
    const second = projectSessionListRows(rows);
    expect(second[3]?.taskMove).toBeUndefined();
  });

  it('batches readRuntimePluginSettings without repeating store reads across rows', async () => {
    await writeRuntimePluginSettings('session-0', {
      'will-search-memory': [{ pluginId: 'plugin-x', onFailure: 'allow' }],
    });
    const rows = Array.from({ length: 40 }, (_, i) => makeListRow(`session-${i}`));
    setSessionRuntimeProjector((session) => ({
      runtimePluginsSelected: !!readRuntimePluginSettings(session.id),
    }));

    const mapped = projectSessionListRows(rows);
    expect(mapped[0]?.runtimePluginsSelected).toBe(true);
    expect(mapped[1]?.runtimePluginsSelected).toBe(false);
  });

  it('observes external model-groups.json updates immediately after a batch finishes', () => {
    const mgFile = ownerScopedPath('model-groups.json');
    fs.mkdirSync(path.dirname(mgFile), { recursive: true });
    fs.writeFileSync(
      mgFile,
      JSON.stringify({
        routes: [{ id: 'r1', name: 'V1', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5' }] }],
      }),
    );
    const pickedKey = modelGroupCandidateKey({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-5',
    });
    expect(
      bindModelGroupSession('session-0', { type: 'route', id: 'r1' }, pickedKey, 1000),
    ).toBe(true);
    expect(
      bindModelGroupSession('session-1', { type: 'route', id: 'r1' }, pickedKey, 1000),
    ).toBe(true);

    setSessionRuntimeProjector((session) => {
      const binding = peekModelGroupSessionBinding(session.id);
      if (!binding) return {};
      const modelGroup = projectModelGroupSessionListBinding({
        binding,
        config: readModelGroupsConfigForSelected(),
        current: session,
        readTaskAccount: () => undefined,
      });
      return modelGroup.modelGroupBinding ? modelGroup : {};
    });

    const rows = [makeListRow('session-0'), makeListRow('session-1')];
    const statSpy = vi.spyOn(fs, 'statSync');
    const first = projectSessionListRows(rows);
    expect(first[0]?.modelGroupBinding?.routeName).toBe('V1');
    expect(first[1]?.modelGroupBinding?.routeName).toBe('V1');
    const firstStats = statSpy.mock.calls.filter(([target]) => String(target).endsWith('model-groups.json'));
    expect(firstStats.length).toBe(1);

    fs.writeFileSync(
      mgFile,
      JSON.stringify({
        routes: [{ id: 'r1', name: 'V2', strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5' }] }],
      }),
    );
    const bumped = new Date(Date.now() + 5_000);
    fs.utimesSync(mgFile, bumped, bumped);

    const second = projectSessionListRows(rows);
    expect(second[0]?.modelGroupBinding?.routeName).toBe('V2');
    expect(second[1]?.modelGroupBinding?.routeName).toBe('V2');
  });

  it('batches sync disk reads inside readRemoteTaskPage instead of reading per row', async () => {
    writeModelGroupsConfig({
      routes: [
        {
          id: 'route-page',
          name: 'Page Route',
          strategy: 'order',
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5' }],
        },
      ],
    });
    const pickedKey = modelGroupCandidateKey({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-5',
    });
    expect(
      bindModelGroupSession('page-0', { type: 'route', id: 'route-page' }, pickedKey, 1000),
    ).toBe(true);
    expect(
      bindModelGroupSession('page-1', { type: 'route', id: 'route-page' }, pickedKey, 1000),
    ).toBe(true);

    const observedBatchFlags: boolean[] = [];
    setSessionRuntimeProjector((session) => {
      observedBatchFlags.push(isInSyncReadBatch());
      const binding = peekModelGroupSessionBinding(session.id);
      if (!binding) return {};
      const modelGroup = projectModelGroupSessionListBinding({
        binding,
        config: readModelGroupsConfigForSelected(),
        current: session,
        readTaskAccount: () => undefined,
      });
      return modelGroup.modelGroupBinding ? modelGroup : {};
    });

    const rows = Array.from({ length: 20 }, (_, i) => makeListRow(`page-${i}`));
    const statSpy = vi.spyOn(fs, 'statSync');

    const page = await readRemoteTaskPage({
      limit: 20,
      includePinned: false,
      read: async () => rows,
      assertCurrent: () => {},
    });

    expect(page.sessions).toHaveLength(20);
    expect(page.sessions[0]?.modelGroupBinding?.routeName).toBe('Page Route');
    expect(observedBatchFlags).toHaveLength(20);
    expect(observedBatchFlags.every(Boolean)).toBe(true);

    const moveStats = statSpy.mock.calls.filter(([target]) =>
      String(target).endsWith(path.join('task-copies', 'records')),
    );
    const modelGroupStats = statSpy.mock.calls.filter(([target]) =>
      String(target).endsWith('model-groups.json'),
    );
    expect(moveStats.length).toBe(1);
    expect(modelGroupStats.length).toBe(1);
  });
});
