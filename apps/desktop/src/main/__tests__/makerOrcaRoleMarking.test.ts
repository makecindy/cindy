import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { ScriptTarget, transpileModule } from 'typescript';
import { shouldNotifyAgentIslandForSession } from '../agent-island/notificationPolicy.js';
import {
  forgetKnownOrcaWorkerSession as forgetWorkerIdentity,
  isKnownOrcaWorkerSession,
  markKnownOrcaWorkerSession,
} from '../maker-ipc/orcaManualInterrupt.js';

import { commitVolatileAppSession } from '../appSessionState.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { runDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  getCurrentDbClientUserId,
  setCurrentDbClient,
} from '../localDb/client/current.js';
import { createDbClientForHandle } from '../localDb/client/createDbClientForHandle.js';
import { setSessionOrcaRole } from '../localDb/orcaTeamStore.js';
import * as schema from '../localDb/schema.js';
import { configureUserDataDir } from '../userDataPath.js';
import { memberWriter } from '../device-link/memberWriteFence.js';
import { createEmbeddedMemberRoleWriter } from '../maker-ipc/orcaEmbeddedMemberRoleCore.js';
import { createSetSessionThinkingEnabled } from '../maker-ipc/sessionRuntimeAxisSettings';

const registerSource = readFileSync(
  resolve(__dirname, '..', 'maker-ipc', 'register.ts'),
  'utf8',
);
const makerHostSource = readFileSync(
  resolve(__dirname, '..', 'maker-host', 'index.ts'),
  'utf8',
);

describe('maker Orca role marking IPC boundary', () => {
  it('exposes explicit markOrcaRole IPC for post-addWorker marking', () => {
    expect(registerSource).toContain('ipcMain.handle(MAKER_INVOKE.MARK_ORCA_ROLE');
    expect(registerSource).toContain('await markOrcaRoleIfNeeded(sessionId, role);');
  });

  it('forwards Worker lifecycle activity while retaining the hidden-task boundary', () => {
    const source = registerSource.match(/function shouldNotifyAgentIslandForSession\(sessionId: string\): boolean \{[\s\S]*?\n\}/)?.[0];
    if (!source) throw new Error('Activity forwarding gate missing');
    const gate = new Function('isSessionHiddenSync', 'isKnownOrcaWorkerSession',
      'shouldNotifyAgentIslandForSessionByPolicy', 'AGENT_ISLAND_DISPLAY_CONFIG',
      transpileModule(`${source}\nreturn shouldNotifyAgentIslandForSession;`, {
        compilerOptions: { target: ScriptTarget.ES2022 },
      }).outputText,
    )((id: string) => id === 'hidden', (id: string) => id === 'worker',
      shouldNotifyAgentIslandForSession, { notifyOrcaWorkerSessions: false }) as (id: string) => boolean;
    expect(gate('worker')).toBe(true);
    expect(gate('ordinary')).toBe(true);
    expect(gate('hidden')).toBe(false);
  });

  it.each([false, true])('discards Worker activity before forgetting its notification identity (publish failure: %s)', publishFails => {
    const source = registerSource.match(/function forgetKnownOrcaWorkerSession\(sessionId: string\): void \{[\s\S]*?\n\}/)?.[0];
    const closeSource = registerSource.match(/function handleAgentIslandSessionClosedAfterCleanup\([\s\S]*?\n\}/)?.[0];
    if (!source || !closeSource) throw new Error('Worker activity cleanup boundary missing');
    const warn = vi.fn();
    const handleSessionClosed = vi.fn(() => {
      expect(isKnownOrcaWorkerSession('archive-worker')).toBe(true);
      if (publishFails) throw new Error('projection publish failed');
    });
    const forget = new Function('getAgentIslandService', 'forgetOrcaWorkerIdentity', 'log',
      transpileModule(`${closeSource}\n${source}\nreturn forgetKnownOrcaWorkerSession;`, {
        compilerOptions: { target: ScriptTarget.ES2022 },
      }).outputText,
    )(() => ({ handleSessionClosed }), forgetWorkerIdentity, { warn }) as (id: string) => void;
    markKnownOrcaWorkerSession('archive-worker');
    try {
      expect(() => forget('archive-worker')).not.toThrow();
      expect(handleSessionClosed).toHaveBeenCalledWith('archive-worker', { reason: 'discarded' });
      expect(isKnownOrcaWorkerSession('archive-worker')).toBe(false);
      expect(warn).toHaveBeenCalledTimes(publishFails ? 1 : 0);
    } finally {
      forgetWorkerIdentity('archive-worker');
    }
  });

  it('persists the Worker role despite a notification refresh failure', async () => {
    const source = registerSource.match(/  async function markOrcaRoleIfNeeded\([\s\S]*?\n  \}/)?.[0];
    if (!source) throw new Error('Orca role marking boundary missing');
    const ownerClient = {} as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(ownerClient, 'role-mark-user');
    const owner = getCurrentDbClientSnapshot()!;
    const warn = vi.fn();
    const refresh = vi.fn(() => { throw new Error('notification publish failed'); });
    let persistedRole: string | undefined;
    const setSessionOrcaRole = vi.fn(async (_id: string, role: string,
      options: { owner: object; assertCurrent(): void }) => {
      expect(options.owner).toBe(owner);
      options.assertCurrent();
      persistedRole = role;
    });
    const markRole = new Function('getCurrentDbClientSnapshot', 'assertSessionCreationCurrent',
      'assertReviewSettingsUnlocked', 'createEmbeddedMemberRoleWriter', 'markKnownOrcaWorkerSession',
      'getAgentIslandService', 'broadcastSessionPatched', 'broadcastToAllWindows', 'MAKER_PUSH',
      'setSessionOrcaRole', 'log',
      transpileModule(`${source}\nreturn markOrcaRoleIfNeeded;`, {
        compilerOptions: { target: ScriptTarget.ES2022 },
      }).outputText,
    )(getCurrentDbClientSnapshot, () => {}, async () => {}, createEmbeddedMemberRoleWriter,
      markKnownOrcaWorkerSession, () => ({ handleNotificationMuteChanged: refresh }),
      vi.fn(), vi.fn(), { ORCA_WORKER_CHANGED: 'maker:orca-worker-changed' },
      setSessionOrcaRole, { warn }) as (id: string, role: 'worker') => Promise<void>;
    try {
      await expect(markRole('new-worker', 'worker')).resolves.toBeUndefined();
      expect(persistedRole).toBe('worker');
      expect(isKnownOrcaWorkerSession('new-worker')).toBe(true);
      expect(refresh).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      clearCurrentDbClient(ownerClient);
      forgetWorkerIdentity('new-worker');
    }
  });

  it.each([false, true])('commits the local Worker role before an account switch only with a current creation lease (revoked=%s)', async revoked => {
    const source = registerSource.match(/  async function markOrcaRoleIfNeeded\([\s\S]*?\n  \}/)?.[0];
    if (!source) throw new Error('Orca role marking boundary missing');
    const createRoleDb = (sessionId: string) => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, source TEXT NOT NULL, orca_role TEXT, orca_remote_lead TEXT, hidden_at INTEGER, notifications_muted INTEGER);');
      db.prepare("INSERT INTO sessions(id, status, source, orca_role) VALUES (?, 'active', 'manual', NULL)").run(sessionId);
      return { db, client: createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) }) };
    };
    const sessionId = 'shared-local-worker-id';
    const accountA = createRoleDb(sessionId);
    const accountB = createRoleDb(sessionId);
    const reviewGate = Promise.withResolvers<void>();
    const refreshAccounts: Array<string | null> = [];
    const registerAccounts: Array<string | null> = [];
    const warn = vi.fn();
    const markRole = new Function('getCurrentDbClientSnapshot', 'assertSessionCreationCurrent',
      'assertReviewSettingsUnlocked', 'createEmbeddedMemberRoleWriter', 'markKnownOrcaWorkerSession',
      'getAgentIslandService', 'broadcastSessionPatched', 'broadcastToAllWindows', 'MAKER_PUSH',
      'setSessionOrcaRole', 'log',
      transpileModule(`${source}\nreturn markOrcaRoleIfNeeded;`, {
        compilerOptions: { target: ScriptTarget.ES2022 },
      }).outputText,
    )(
      getCurrentDbClientSnapshot,
      () => {},
      () => reviewGate.promise,
      createEmbeddedMemberRoleWriter,
      (id: string) => {
        registerAccounts.push(getCurrentDbClientUserId());
        markKnownOrcaWorkerSession(id);
      },
      () => ({
        handleNotificationMuteChanged: () => {
          refreshAccounts.push(getCurrentDbClientUserId());
        },
      }),
      vi.fn(),
      vi.fn(),
      { ORCA_WORKER_CHANGED: 'maker:orca-worker-changed' },
      setSessionOrcaRole,
      { warn },
    ) as (id: string, role: 'worker', access?: () => void, fence?: undefined, check?: () => void) => Promise<void>;
    setCurrentDbClient(accountA.client, 'account-a');
    try {
      let current = true;
      const pending = markRole(sessionId, 'worker', undefined, undefined, () => {
        if (!current) throw new Error('creation lease revoked');
      });
      current = !revoked;
      reviewGate.resolve();
      queueMicrotask(() => {
        setCurrentDbClient(accountB.client, 'account-b');
      });
      if (revoked) await expect(pending).rejects.toThrow('creation lease revoked');
      else await expect(pending).resolves.toBeUndefined();
      const roleA = (accountA.db.prepare('SELECT orca_role FROM sessions WHERE id = ?').get(sessionId) as { orca_role: string | null }).orca_role;
      const roleB = (accountB.db.prepare('SELECT orca_role FROM sessions WHERE id = ?').get(sessionId) as { orca_role: string | null }).orca_role;
      expect({ registerAccounts, refreshAccounts, roleA, roleB }).toEqual({
        registerAccounts: revoked ? [] : ['account-a'],
        refreshAccounts: revoked ? [] : ['account-a'],
        roleA: revoked ? null : 'worker',
        roleB: null,
      });
    } finally {
      clearCurrentDbClient();
      forgetWorkerIdentity(sessionId);
      accountA.db.close();
      accountB.db.close();
    }
  });

  it('enforces member fence admission and single commit notifications in orcaEmbeddedMemberRoleCore', async () => {
    const tx = vi.fn(async (_name: string, _args: unknown, _transfer: unknown[], check?: () => void) => {
      check?.();
      return { changed: true, lead: 'lead-1' };
    });
    const ownerClient = { tx } as unknown as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(ownerClient, 'core-role-user');
    const owner = getCurrentDbClientSnapshot()!;
    const onWorkerCommitted = vi.fn();
    const onRoleChanged = vi.fn();
    const callbacks = { onWorkerCommitted, onRoleChanged };
    try {
      const localWriter = createEmbeddedMemberRoleWriter(owner, () => {});
      expect(localWriter.persistIfMember('worker-1', 'worker', callbacks)).toBeNull();
      expect(tx).not.toHaveBeenCalled();

      const missingFenceWriter = createEmbeddedMemberRoleWriter(owner, () => {}, {
        memberAccess: () => {},
      });
      await expect(missingFenceWriter.persistIfMember('worker-1', 'worker', callbacks))
        .rejects.toThrow('[ACCESS_REVOKED] Member write fence unavailable');
      expect(tx).not.toHaveBeenCalled();

      let authorized = false;
      const fence = { peerKey: 'orca-member:controller:phone', version: 'v1' };
      const revokedWriter = createEmbeddedMemberRoleWriter(owner, () => {}, {
        memberAccess: () => {
          if (!authorized) throw new Error('[PERMISSION_DENIED] Member authority changed');
        },
        memberFence: fence,
      });
      await expect(revokedWriter.persistIfMember('worker-1', 'worker', callbacks))
        .rejects.toThrow('PERMISSION_DENIED');
      expect(onWorkerCommitted).not.toHaveBeenCalled();
      expect(onRoleChanged).not.toHaveBeenCalled();

      authorized = true;
      let observedFence: unknown;
      tx.mockImplementationOnce(async (_name: string, _args: unknown, _transfer: unknown[], check?: () => void) => {
        observedFence = memberWriter.getStore();
        check?.();
        return { changed: true, lead: 'lead-1' };
      });
      await expect(revokedWriter.persistIfMember('worker-1', 'worker', callbacks)).resolves.toBeUndefined();
      expect(observedFence).toEqual(fence);
      expect(onWorkerCommitted).toHaveBeenCalledTimes(1);
      expect(onWorkerCommitted).toHaveBeenCalledWith('worker-1');
      expect(onRoleChanged).toHaveBeenCalledTimes(1);
      expect(onRoleChanged).toHaveBeenCalledWith('worker-1', 'worker', 'lead-1', expect.any(Object));
    } finally {
      clearCurrentDbClient(ownerClient);
    }
  });

  it('scopes member role broadcasts to the original owner and tolerates post-commit notification refresh errors', async () => {
    const source = registerSource.match(/  async function markOrcaRoleIfNeeded\([\s\S]*?\n  \}/)?.[0];
    if (!source) throw new Error('Orca role marking boundary missing');
    const dir = mkdtempSync(join(tmpdir(), 'orca-member-role-scope-'));
    configureUserDataDir(dir);
    commitVolatileAppSession('cloud', 'owner-a', true);
    const fence = { peerKey: 'orca-member:controller:phone', version: 'v1' };
    let switchOwnerDuringTx = false;
    let throwOnNotificationRefresh = false;
    const tx = vi.fn(async (_name: string, _args: unknown, _transfer: unknown[], check?: () => void) => {
      check?.();
      if (switchOwnerDuringTx) {
        commitVolatileAppSession('cloud', 'owner-b', true);
      }
      return { changed: true, lead: 'lead-1' };
    });
    const ownerClient = { tx } as unknown as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(ownerClient, 'owner-a');
    const broadcastSessionPatched = vi.fn();
    const broadcastToAllWindows = vi.fn();
    const refresh = vi.fn(() => {
      if (throwOnNotificationRefresh) throw new Error('notification refresh failed');
    });
    const markRole = new Function('getCurrentDbClientSnapshot', 'assertSessionCreationCurrent',
      'assertReviewSettingsUnlocked', 'createEmbeddedMemberRoleWriter', 'markKnownOrcaWorkerSession',
      'getAgentIslandService', 'broadcastSessionPatched', 'broadcastToAllWindows', 'MAKER_PUSH',
      'setSessionOrcaRole', 'log',
      transpileModule(`${source}\nreturn markOrcaRoleIfNeeded;`, {
        compilerOptions: { target: ScriptTarget.ES2022 },
      }).outputText,
    )(
      getCurrentDbClientSnapshot,
      () => {},
      async () => {},
      createEmbeddedMemberRoleWriter,
      markKnownOrcaWorkerSession,
      () => ({ handleNotificationMuteChanged: refresh }),
      broadcastSessionPatched,
      broadcastToAllWindows,
      { ORCA_WORKER_CHANGED: 'maker:orca-worker-changed' },
      vi.fn(async () => {}),
      { warn: vi.fn() },
    ) as (id: string, role: 'worker', memberAccess?: () => void, memberFence?: typeof fence) => Promise<void>;
    try {
      const capturedScope = captureDataOwnerBroadcastScope();
      let alsScopeCurrent = true;
      throwOnNotificationRefresh = true;
      await expect(
        runDeviceLinkInvokeContext(
          {
            controllerDeviceId: 'phone',
            channel: 'maker:mark-orca-role',
            assertOrcaMemberAccess: () => {},
            memberNotification: { scope: capturedScope, current: () => alsScopeCurrent },
          },
          () => memberWriter.run(fence, () => markRole('member-worker-1', 'worker')),
        ),
      ).resolves.toBeUndefined();
      expect(isKnownOrcaWorkerSession('member-worker-1')).toBe(true);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(broadcastSessionPatched).toHaveBeenCalledTimes(1);
      expect(broadcastSessionPatched).toHaveBeenCalledWith('member-worker-1', { orcaRole: 'worker' }, capturedScope);
      expect(broadcastToAllWindows).toHaveBeenCalledTimes(1);
      expect(broadcastToAllWindows).toHaveBeenCalledWith(
        'maker:orca-worker-changed',
        { leadSessionId: 'lead-1' },
        capturedScope,
      );

      broadcastSessionPatched.mockClear();
      broadcastToAllWindows.mockClear();
      refresh.mockClear();
      forgetWorkerIdentity('member-worker-1');
      throwOnNotificationRefresh = false;
      alsScopeCurrent = false;
      await expect(
        runDeviceLinkInvokeContext(
          {
            controllerDeviceId: 'phone',
            channel: 'maker:mark-orca-role',
            assertOrcaMemberAccess: () => {},
            memberNotification: { scope: capturedScope, current: () => alsScopeCurrent },
          },
          () => memberWriter.run(fence, () => markRole('member-worker-1', 'worker')),
        ),
      ).resolves.toBeUndefined();
      expect(isKnownOrcaWorkerSession('member-worker-1')).toBe(false);
      expect(refresh).not.toHaveBeenCalled();
      expect(broadcastSessionPatched).not.toHaveBeenCalled();
      expect(broadcastToAllWindows).not.toHaveBeenCalled();

      broadcastSessionPatched.mockClear();
      broadcastToAllWindows.mockClear();
      refresh.mockClear();
      switchOwnerDuringTx = true;
      await expect(
        markRole('member-worker-2', 'worker', () => {}, fence),
      ).resolves.toBeUndefined();
      expect(isKnownOrcaWorkerSession('member-worker-2')).toBe(false);
      expect(refresh).not.toHaveBeenCalled();
      expect(broadcastSessionPatched).not.toHaveBeenCalled();
      expect(broadcastToAllWindows).not.toHaveBeenCalled();

      broadcastSessionPatched.mockClear();
      broadcastToAllWindows.mockClear();
      refresh.mockClear();
      switchOwnerDuringTx = false;
      tx.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
      await expect(
        markRole('member-worker-3', 'worker', () => {}, fence),
      ).rejects.toThrow('SQLITE_BUSY');
      expect(isKnownOrcaWorkerSession('member-worker-3')).toBe(false);
      expect(refresh).not.toHaveBeenCalled();
      expect(broadcastSessionPatched).not.toHaveBeenCalled();
      expect(broadcastToAllWindows).not.toHaveBeenCalled();
    } finally {
      clearCurrentDbClient(ownerClient);
      forgetWorkerIdentity('member-worker-1');
      forgetWorkerIdentity('member-worker-2');
      forgetWorkerIdentity('member-worker-3');
      commitVolatileAppSession('signed-out', null, true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects Review sessions before either Orca entry point can mutate state', () => {
    const roleMarkingSource = registerSource.slice(
      registerSource.indexOf('async function markOrcaRoleIfNeeded'),
      registerSource.indexOf('async function bootstrapSession'),
    );
    const collabGuardSource = registerSource.slice(
      registerSource.indexOf('async function assertLeadCollabProjectEnabled'),
      registerSource.indexOf('async function sendUserMessageWithAwaitedGitBaseline'),
    );

    expectOrder(
      roleMarkingSource,
      'await assertReviewSettingsUnlocked(sessionId);',
      'await setSessionOrcaRole(sessionId, orcaRole, { owner: owner!, assertCurrent });',
    );
    expectOrder(
      collabGuardSource,
      'await assertReviewSettingsUnlocked(leadSessionId);',
      'const lead = maker.getSession(leadSessionId);',
    );
  });

  it('registers rehydrated worker sessions as known before Maker publishes them', () => {
    const successHookSource = makerHostSource.slice(
      makerHostSource.indexOf('onStartSucceeded:'),
      makerHostSource.indexOf('getCodexHistoryHasProductPrompt:'),
    );

    expect(successHookSource).toContain("createOpts.orcaRole === 'worker' || createOpts.vendorOptions?.orcaRemoteWorker === true");
    expect(successHookSource).toContain('markKnownOrcaWorkerSession(sessionId);');
  });

  it('rejects Review sessions before thinking can be flipped', async () => {
    const setThinkingEnabled = vi.fn(async () => {});
    const handle = createSetSessionThinkingEnabled({
      maker: { getSession: () => ({ setThinkingEnabled }) } as never,
      assertReviewSettingsUnlocked: async () => { throw new Error('Review task settings are fixed to the source task'); },
      captureSharedTaskSettingGuard: () => Object.assign(() => {}, { admit: () => {} }) as never,
    });
    await expect(handle('review-task', true)).rejects.toThrow('Review task settings are fixed to the source task');
    expect(setThinkingEnabled).not.toHaveBeenCalled();
  });
});

function expectOrder(source: string, before: string, after: string): void {
  const beforeIndex = source.indexOf(before);
  const afterIndex = source.indexOf(after);
  expect(beforeIndex).toBeGreaterThanOrEqual(0);
  expect(afterIndex).toBeGreaterThan(beforeIndex);
}
