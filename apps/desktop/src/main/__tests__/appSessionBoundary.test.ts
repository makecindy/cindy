import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path, { resolve } from 'node:path';
import ts from 'typescript';

const ghostBoundary = vi.hoisted(() => ({ stable: false }));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => `C:/tmp/cindy-${name}`,
  },
}));

vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn() }),
}));

vi.mock('../maker-host/override-settings-file.js', () => ({
  createOverrideSettingsFile: () => ({
    read: () => ({ activeMode: 'signed-out' }),
    writePatch: vi.fn(),
  }),
}));

vi.mock('../authBoundaryQuarantine.js', () => ({
  isGhostSkillProjectionBoundaryStableForOwner: () => ghostBoundary.stable,
}));

import {
  beginAppSessionBoundary,
  onAppSessionInvalidated,
  onAppSessionPreInvalidation,
  onAppSessionCommitted,
  getDataOwnerLifetime,
  commitActiveAppSession,
  commitVolatileAppSession,
  getActiveAppSession,
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  setAppSessionCommitBoundaryHook,
} from '../appSessionState.js';
import {
  captureSessionRuntimeControlOwnerEpoch,
  clearAllSessionRuntimeControlStates,
  sessionRuntimeControlOwnerEpochMatches,
} from '../maker-ipc/sessionRuntimeControl.js';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, setDataOwnerGeneration } from '../../renderer/contexts/dataOwnerGeneration';
import { createComposerDraftStore } from '../maker-host/composerDraftsCore.js';
import { createDesktopRemoteOutboxStore } from '../maker-host/remoteOutboxStoreCore.js';

const authSource = readFileSync(resolve(process.cwd(), 'src/main/authManager.ts'), 'utf8').replace(/\r\n/g, '\n');
const parsedAuthSource = ts.createSourceFile('authManager.ts', authSource, ts.ScriptTarget.ES2022, true);
function extractAuthFunction(name: string): string {
  const node = parsedAuthSource.statements.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  );
  if (!node) throw new Error(`Missing production function ${name}`);
  return node.getText(parsedAuthSource);
}
const compiledCommit = ts.transpileModule(
  `${extractAuthFunction('commitCloudAppSession')}\nreturn commitCloudAppSession;`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;
const createCloudCommit = new Function(
  'isPassiveSharedUserDataInstance',
  'commitVolatileAppSession',
  'commitActiveAppSession',
  'isAppSessionBoundaryPending',
  'notifyRenderer',
  `${compiledCommit}\nreturn commitCloudAppSession;`,
) as (
  passive: () => boolean,
  volatileCommit: typeof commitVolatileAppSession,
  activeCommit: typeof commitActiveAppSession,
  boundaryPending: typeof isAppSessionBoundaryPending,
  notify: () => void,
) => (ownerId: string, authRealmChanged: boolean) => void;

const compiledCloudOwnerCommit = ts.transpileModule(
  `${extractAuthFunction('withCloudOwnerCommit')}\n${extractAuthFunction('commitCloudAppSession')}\nreturn { withCloudOwnerCommit, commitCloudAppSession };`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

type CloudOwnerCommitHarness = {
  withCloudOwnerCommit: <T>(opts: {
    explicitLogin?: boolean;
    previousOwnerId: string | null;
    nextOwnerId: string;
    prepareTransition: () => Promise<void>;
    prepareCommit?: () => Promise<void>;
    commit: () => T | Promise<T>;
  }) => Promise<T>;
  commitCloudAppSession: (ownerId: string, authRealmChanged?: boolean) => void;
};

function createCloudOwnerCommitHarness(deps: {
  passive?: () => boolean;
  withGhostSkillProjectionOwnerCommit: (opts: {
    previousOwnerId: string | null;
    nextOwnerId: string;
    prepareTransition?: (ctx: { ownerChanged: boolean }) => Promise<void>;
    prepareCommit?: () => Promise<void>;
    commit: () => unknown;
    onCommitFailure?: (ctx: { commitApplied: boolean }) => void;
  }) => Promise<unknown>;
  notifyRenderer: () => void;
  notifyRendererAuthBoundaryPending?: () => void;
  enterOwnerChangeShellPending?: () => void;
  leaveOwnerChangeShellPending?: () => void;
  projectionRepairTeardown?: (reason: string) => Promise<void>;
  reserveCloudOwnerData?: () => { finalize: () => boolean; rollback: () => boolean };
  requestStableOwnerPostCommit?: (reason: string) => void;
}): CloudOwnerCommitHarness {
  const bindings = {
    assertNotClientModeLocalAuthWrite: () => {},
    isPassiveSharedUserDataInstance: deps.passive ?? (() => false),
    withGhostSkillProjectionReadOnlyOwner: async <T>(_ownerId: string, fn: () => T | Promise<T>) => fn(),
    withGhostSkillProjectionOwnerCommit: deps.withGhostSkillProjectionOwnerCommit,
    notifyRendererAuthBoundaryPending: deps.notifyRendererAuthBoundaryPending ?? (() => {}),
    enterOwnerChangeShellPending: deps.enterOwnerChangeShellPending ?? (() => {}),
    leaveOwnerChangeShellPending: deps.leaveOwnerChangeShellPending ?? (() => {}),
    beginAppSessionBoundary,
    isAppSessionBoundaryPending,
    projectionRepairTeardown: deps.projectionRepairTeardown ?? (async () => {}),
    reserveCloudOwnerData: deps.reserveCloudOwnerData ?? (() => ({ finalize: () => true, rollback: () => true })),
    getActiveAppSession,
    commitActiveAppSession,
    commitVolatileAppSession,
    notifyRenderer: deps.notifyRenderer,
    requestStableOwnerPostCommit: deps.requestStableOwnerPostCommit ?? (() => {}),
  };
  return new Function(...Object.keys(bindings), compiledCloudOwnerCommit)(
    ...Object.values(bindings),
  ) as CloudOwnerCommitHarness;
}

describe('application session boundary isolation', () => {
  it('does not change the session when synchronous authorization revocation fails', () => {
    const original = getActiveAppSession();
    const unsubscribe = onAppSessionPreInvalidation(() => { throw new Error('revocation failed'); });
    try {
      expect(() => beginAppSessionBoundary()).toThrow('revocation failed');
      expect(isAppSessionBoundaryPending()).toBe(false);
      expect(() => commitActiveAppSession(original.mode, original.dataOwnerId, true)).toThrow('revocation failed');
      expect(() => commitVolatileAppSession(original.mode, original.dataOwnerId, true)).toThrow('revocation failed');
      expect(getActiveAppSession()).toEqual(original);
    } finally { unsubscribe(); }
  });

  it('cancels request scopes before boundaries and generation changes, and unsubscribes on completion', () => {
    const observed: number[] = [];
    const unsubscribe = onAppSessionInvalidated(() => observed.push(getActiveAppSession().generation));
    const initial = getActiveAppSession();
    const release = beginAppSessionBoundary();
    release();
    commitActiveAppSession(initial.mode, initial.dataOwnerId, true);
    commitVolatileAppSession(initial.mode, initial.dataOwnerId, true);
    unsubscribe();
    const nextRelease = beginAppSessionBoundary();
    nextRelease();
    expect(observed).toEqual([initial.generation, initial.generation, initial.generation + 1]);
  });

  it.each([commitActiveAppSession, commitVolatileAppSession])('notifies after publishing a new owner and supports unsubscribe', (commit) => {
    const original = getActiveAppSession();
    const observed: string[] = [];
    const observedLifetimes: number[] = [];
    const unsubscribe = onAppSessionCommitted(() => {
      observed.push(activeOwnerScopeKey());
      observedLifetimes.push(getDataOwnerLifetime());
    });
    try {
      const next = commit('cloud', 'shortcut-owner', true);
      expect(observed).toEqual([`cloud:shortcut-owner:${next.generation}`]);
      expect(observedLifetimes).toEqual([getDataOwnerLifetime()]);
      commit('cloud', 'shortcut-owner');
      expect(observed).toHaveLength(1);
      unsubscribe();
      commit('local');
      expect(observed).toHaveLength(1);
    } finally {
      unsubscribe();
      commit(original.mode, original.dataOwnerId);
    }
  });

  it('does not treat a different durable Ghost projection owner as an App transition', () => {
    ghostBoundary.stable = false;
    expect(isAppSessionBoundaryPending()).toBe(false);
  });

  it('still fails closed during a real process-local App owner transition', () => {
    const release = beginAppSessionBoundary();
    expect(isAppSessionBoundaryPending()).toBe(true);
    release();
    expect(isAppSessionBoundaryPending()).toBe(false);
  });

  it('invalidates in-flight runtime mutations synchronously with the owner commit', () => {
    const captured = captureSessionRuntimeControlOwnerEpoch();
    const observedModes: string[] = [];
    setAppSessionCommitBoundaryHook(() => {
      observedModes.push(getActiveAppSession().mode);
      clearAllSessionRuntimeControlStates();
    });

    try {
      commitActiveAppSession('local');
    } finally {
      setAppSessionCommitBoundaryHook(null);
    }

    expect(observedModes).toEqual(['signed-out']);
    expect(sessionRuntimeControlOwnerEpochMatches(captured)).toBe(false);
  });

  it('keeps the runtime owner epoch across a same-owner generation bump', () => {
    const current = getActiveAppSession();
    const captured = captureSessionRuntimeControlOwnerEpoch();
    const hook = vi.fn();
    setAppSessionCommitBoundaryHook(hook);

    try {
      const bumped = commitActiveAppSession(
        current.mode,
        current.dataOwnerId ?? undefined,
        true,
      );

      expect(bumped.generation).toBe(current.generation + 1);
      expect(hook).not.toHaveBeenCalled();
      expect(sessionRuntimeControlOwnerEpochMatches(captured)).toBe(true);
    } finally {
      setAppSessionCommitBoundaryHook(null);
    }
  });

  it.each([['primary', commitActiveAppSession], ['passive', commitVolatileAppSession]] as const)(
    'invalidates request scopes and queued push stamps on a same-id realm move in %s instances', (_name, commit) => {
      commit('cloud', 'shared-membership-id');
      const oldScope = activeOwnerScopeKey();
      const oldStamp = getActiveDataOwnerPushStamp();
      const hook = vi.fn();
      setAppSessionCommitBoundaryHook(hook);
      try {
        commit('cloud', 'shared-membership-id', true);
        expect(activeOwnerScopeKey()).not.toBe(oldScope);
        expect(getActiveDataOwnerPushStamp()).toEqual({
          dataOwnerId: oldStamp.dataOwnerId, ownerGeneration: oldStamp.ownerGeneration + 1,
        });
        const movedScope = activeOwnerScopeKey();
        const movedStamp = getActiveDataOwnerPushStamp();
        setDataOwnerGeneration(movedStamp.dataOwnerId, movedStamp.ownerGeneration);
        expect(isDataOwnerPushCurrent(oldStamp)).toBe(false);
        expect(isDataOwnerPushCurrent(movedStamp)).toBe(true);
        commit('cloud', 'shared-membership-id');
        expect(activeOwnerScopeKey()).toBe(movedScope);
        expect(getActiveDataOwnerPushStamp()).toEqual(movedStamp);
        expect(hook).not.toHaveBeenCalled();
      } finally {
        setAppSessionCommitBoundaryHook(null);
      }
    },
  );

  it('does not create a boundary for a repeated volatile commit to the same owner', () => {
    const current = getActiveAppSession();
    const targetMode = current.mode === 'signed-out' ? 'local' : 'signed-out';
    const hook = vi.fn();
    setAppSessionCommitBoundaryHook(hook);

    try {
      const first = commitVolatileAppSession(targetMode);
      const captured = captureSessionRuntimeControlOwnerEpoch();
      const repeated = commitVolatileAppSession(targetMode);

      expect(hook).toHaveBeenCalledTimes(1);
      expect(repeated).toEqual(first);
      expect(sessionRuntimeControlOwnerEpochMatches(captured)).toBe(true);
    } finally {
      setAppSessionCommitBoundaryHook(null);
    }
  });
});

describe('cloud session realm publication', () => {
  it.each([false, true])('publishes a realm generation before yielding to post-commit work (passive=%s)', async (passive) => {
    commitActiveAppSession('cloud', 'shared-membership-id');
    const previous = getActiveAppSession();
    setDataOwnerGeneration(previous.dataOwnerId, previous.generation);
    const oldRendererOwner = getDataOwnerGeneration();
    const frames: ReturnType<typeof getActiveAppSession>[] = [];
    const commit = createCloudCommit(
      () => passive, commitVolatileAppSession, commitActiveAppSession, isAppSessionBoundaryPending,
      () => { frames.push(getActiveAppSession()); },
    );
    let finishMigration!: () => void;
    const migration = new Promise<void>((resolve) => { finishMigration = resolve; });
    const transition = (async () => {
      commit('shared-membership-id', true);
      await migration;
    })();
    expect(isAppSessionBoundaryPending()).toBe(false);
    expect(frames).toEqual([{ ...previous, generation: previous.generation + 1 }]);
    for (const frame of frames) setDataOwnerGeneration(frame.dataOwnerId, frame.generation);
    expect(isDataOwnerGenerationCurrent(oldRendererOwner)).toBe(false);
    const current = getActiveAppSession();
    frames.length = 0;
    commit('shared-membership-id', false);
    expect(getActiveAppSession()).toEqual(current);
    expect(frames).toEqual([]);
    finishMigration();
    await transition;
  });

  it('defers cross-realm notification inside withCloudOwnerCommit until boundary and shell gate both close', async () => {
    commitActiveAppSession('signed-out');
    let shellPending = false;
    const events: string[] = [];
    const frames: Array<{
      session: ReturnType<typeof getActiveAppSession>;
      pending: boolean;
      shellPending: boolean;
    }> = [];
    let observedFramesBeforePostCommitWrite = -1;
    const harness = createCloudOwnerCommitHarness({
      notifyRendererAuthBoundaryPending: () => { events.push('boundary-pending'); },
      enterOwnerChangeShellPending: () => { shellPending = true; events.push('enter-shell'); },
      leaveOwnerChangeShellPending: () => { shellPending = false; events.push('leave-shell'); },
      notifyRenderer: () => {
        events.push(`notify:pending=${isAppSessionBoundaryPending()}:shell=${shellPending}`);
        frames.push({
          session: getActiveAppSession(),
          pending: isAppSessionBoundaryPending(),
          shellPending,
        });
      },
      withGhostSkillProjectionOwnerCommit: async (opts) => {
        await opts.prepareTransition?.({ ownerChanged: opts.previousOwnerId !== opts.nextOwnerId });
        await opts.prepareCommit?.();
        const result = await opts.commit();
        observedFramesBeforePostCommitWrite = frames.length;
        await Promise.resolve();
        return result;
      },
    });

    await harness.withCloudOwnerCommit({
      previousOwnerId: null,
      nextOwnerId: 'cross-realm-boundary-owner',
      prepareTransition: async () => {},
      commit: () => harness.commitCloudAppSession('cross-realm-boundary-owner', true),
    });

    expect(observedFramesBeforePostCommitWrite).toBe(0);
    expect(events).toEqual([
      'boundary-pending',
      'enter-shell',
      'leave-shell',
      'notify:pending=false:shell=false',
    ]);
    expect(frames).toEqual([
      {
        session: {
          mode: 'cloud',
          dataOwnerId: 'cross-realm-boundary-owner',
          generation: getActiveAppSession().generation,
        },
        pending: false,
        shellPending: false,
      },
    ]);
  });

  it('hydrates persisted composer drafts and remote outbox via withCloudOwnerCommit final notification without hitting pending boundary', async () => {
    const root = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(os.tmpdir(), 'realm-boundary-hydrate-')));
    const ownerId = 'cross-realm-cold-start-owner';
    const ownerDir = path.join(root, ownerId);
    await fsPromises.mkdir(ownerDir, { recursive: true });
    const draftStore = createComposerDraftStore({
      resolveOwnerScope: activeOwnerScopeKey,
      resolveProfileRoot: () => root,
      resolveFilePath: () => path.join(root, getActiveAppSession().dataOwnerId ?? 'none', 'composer-drafts.json'),
      hasDataOwner: () => getActiveAppSession().dataOwnerId !== null,
      isBoundaryPending: isAppSessionBoundaryPending,
    });
    const outboxStore = createDesktopRemoteOutboxStore({
      resolveOwnerScope: activeOwnerScopeKey,
      resolveFilePath: () => path.join(root, getActiveAppSession().dataOwnerId ?? 'none', 'desktop-remote-outbox.json'),
      isBoundaryPending: isAppSessionBoundaryPending,
    });
    try {
      commitActiveAppSession('cloud', ownerId, true);
      await draftStore.mutate(
        { op: 'setText', sessionKey: 'task-1', text: 'persisted across restart' },
        { caller: 'local' },
      );
      await outboxStore.upsert({
        kind: 'message',
        id: 'message:task-1:client-1',
        deviceId: 'peer-1',
        sessionId: 'task-1',
        clientId: 'client-1',
        createdAt: 1000,
        updatedAt: 1000,
        localSeq: 1,
        deliveryMode: 'queue',
        state: 'queued',
        queued: {
          clientId: 'client-1',
          content: 'queued remote message',
          createdAt: '2026-12-12T00:00:00.000Z',
        },
      });
      draftStore.resetCache();

      commitActiveAppSession('signed-out');
      setDataOwnerGeneration(null, getActiveAppSession().generation);

      let lastHydratedStamp = `${getDataOwnerGeneration().dataOwnerId ?? 'null'}:${getDataOwnerGeneration().generation}`;
      const hydrationErrors: unknown[] = [];
      const pendingHydrations: Array<Promise<void>> = [];
      let hydratedDraftTexts: string[] = [];
      let hydratedOutboxIds: string[] = [];
      let hydrationAttempts = 0;

      const notifyRenderer = () => {
        const snapshot = getActiveAppSession();
        setDataOwnerGeneration(snapshot.dataOwnerId, snapshot.generation);
        const stamp = `${snapshot.dataOwnerId ?? 'null'}:${snapshot.generation}`;
        if (!snapshot.dataOwnerId || stamp === lastHydratedStamp) return;
        lastHydratedStamp = stamp;
        hydrationAttempts += 1;
        pendingHydrations.push(
          Promise.all([
            draftStore.list().then((listed) => {
              hydratedDraftTexts = listed.drafts.map((entry) => entry.text);
            }),
            outboxStore.list().then((records) => {
              hydratedOutboxIds = records.map((rec) => rec.id);
            }),
          ])
            .then(() => undefined)
            .catch((error) => {
              hydrationErrors.push(error);
            }),
        );
      };

      const harness = createCloudOwnerCommitHarness({
        notifyRenderer,
        withGhostSkillProjectionOwnerCommit: async (opts) => {
          await opts.prepareTransition?.({ ownerChanged: opts.previousOwnerId !== opts.nextOwnerId });
          await opts.prepareCommit?.();
          const result = await opts.commit();
          await Promise.resolve();
          return result;
        },
      });

      await harness.withCloudOwnerCommit({
        previousOwnerId: null,
        nextOwnerId: ownerId,
        prepareTransition: async () => {},
        commit: () => harness.commitCloudAppSession(ownerId, true),
      });
      await Promise.all(pendingHydrations);

      expect(hydrationErrors).toEqual([]);
      expect(hydrationAttempts).toBe(1);
      expect(hydratedDraftTexts).toEqual(['persisted across restart']);
      expect(hydratedOutboxIds).toEqual(['message:task-1:client-1']);
    } finally {
      await fsPromises.rm(root, { recursive: true, force: true });
    }
  });

  it('publishes same-owner projection repair final generation once via withCloudOwnerCommit after boundary release', async () => {
    commitActiveAppSession('cloud', 'same-owner-repair');
    const before = getActiveAppSession();
    const frames: Array<{ generation: number; pending: boolean }> = [];
    let framesDuringCommit = -1;
    const harness = createCloudOwnerCommitHarness({
      notifyRenderer: () => {
        frames.push({
          generation: getActiveAppSession().generation,
          pending: isAppSessionBoundaryPending(),
        });
      },
      withGhostSkillProjectionOwnerCommit: async (opts) => {
        await opts.prepareTransition?.({ ownerChanged: false });
        await opts.prepareCommit?.();
        const result = await opts.commit();
        framesDuringCommit = frames.length;
        return result;
      },
    });

    await harness.withCloudOwnerCommit({
      previousOwnerId: 'same-owner-repair',
      nextOwnerId: 'same-owner-repair',
      prepareTransition: async () => {},
      commit: () => harness.commitCloudAppSession('same-owner-repair', true),
    });

    expect(framesDuringCommit).toBe(0);
    expect(frames).toEqual([{ generation: before.generation + 2, pending: false }]);
  });

  it('notifies final state after releasing boundary and shell gate on both pre-commit and post-commit failures', async () => {
    commitActiveAppSession('signed-out');
    let shellPending = false;
    const rollback = vi.fn(() => true);
    const preCommitFrames: Array<{ mode: string; pending: boolean; shellPending: boolean }> = [];
    const preCommitHarness = createCloudOwnerCommitHarness({
      enterOwnerChangeShellPending: () => { shellPending = true; },
      leaveOwnerChangeShellPending: () => { shellPending = false; },
      reserveCloudOwnerData: () => ({ finalize: () => true, rollback }),
      notifyRenderer: () => {
        preCommitFrames.push({
          mode: getActiveAppSession().mode,
          pending: isAppSessionBoundaryPending(),
          shellPending,
        });
      },
      withGhostSkillProjectionOwnerCommit: async (opts) => {
        let applied = false;
        try {
          await opts.prepareTransition?.({ ownerChanged: true });
          await opts.prepareCommit?.();
          const result = await opts.commit();
          applied = true;
          return result;
        } catch (error) {
          opts.onCommitFailure?.({ commitApplied: applied });
          throw error;
        }
      },
    });

    await expect(
      preCommitHarness.withCloudOwnerCommit({
        previousOwnerId: null,
        nextOwnerId: 'failed-pre-commit-owner',
        prepareTransition: async () => {},
        commit: () => {
          throw new Error('pre-commit failure');
        },
      }),
    ).rejects.toThrow('pre-commit failure');
    expect(isAppSessionBoundaryPending()).toBe(false);
    expect(shellPending).toBe(false);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(preCommitFrames).toEqual([{ mode: 'signed-out', pending: false, shellPending: false }]);

    const postCommitFrames: Array<{ dataOwnerId: string | null; pending: boolean; shellPending: boolean }> = [];
    let framesBeforeThrow = -1;
    const postCommitHarness = createCloudOwnerCommitHarness({
      enterOwnerChangeShellPending: () => { shellPending = true; },
      leaveOwnerChangeShellPending: () => { shellPending = false; },
      notifyRenderer: () => {
        postCommitFrames.push({
          dataOwnerId: getActiveAppSession().dataOwnerId,
          pending: isAppSessionBoundaryPending(),
          shellPending,
        });
      },
      withGhostSkillProjectionOwnerCommit: async (opts) => {
        await opts.prepareTransition?.({ ownerChanged: true });
        await opts.prepareCommit?.();
        await opts.commit();
        framesBeforeThrow = postCommitFrames.length;
        throw new Error('post-commit projection write failure');
      },
    });

    await expect(
      postCommitHarness.withCloudOwnerCommit({
        previousOwnerId: null,
        nextOwnerId: 'failed-post-commit-owner',
        prepareTransition: async () => {},
        commit: () => postCommitHarness.commitCloudAppSession('failed-post-commit-owner', true),
      }),
    ).rejects.toThrow('post-commit projection write failure');
    expect(framesBeforeThrow).toBe(0);
    expect(isAppSessionBoundaryPending()).toBe(false);
    expect(shellPending).toBe(false);
    expect(postCommitFrames).toEqual([
      { dataOwnerId: 'failed-post-commit-owner', pending: false, shellPending: false },
    ]);
  });

});
