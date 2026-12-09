import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { SessionRouteLock } from '../../../localDb/sessionRouteLock';

type SessionRouteLockMock = SessionRouteLock &
  MockInstance<(sessionId: string, task: () => Promise<unknown>) => Promise<unknown>>;

const mocks = vi.hoisted(() => {
  const updateWhere = vi.fn(async (_where: unknown) => {});
  const updateSet = vi.fn((_set: unknown) => ({ where: updateWhere }));
  const insertConflict = vi.fn(async (_conflict: unknown) => {});
  const insertValues = vi.fn((_values: unknown) => ({ onConflictDoUpdate: insertConflict }));
  const selectLimit = vi.fn(async (): Promise<unknown[]> => []);
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    updateSet,
    updateWhere,
    insertConflict,
    insertValues,
    selectLimit,
    tx: vi.fn(async () => ({ previousStatus: 'active' as const })),
    webContentsSend: vi.fn(),
    tapWindowBroadcast: vi.fn(),
    retireDeletedPiSubagentState: vi.fn(async () => undefined),
  };
});

vi.mock('../../../localDb/sessionOpening', () => ({
  openSession: vi.fn(
    async (
      input: { body: Record<string, unknown> },
      commit?: (row: Record<string, unknown>, assertCurrent: () => void) => Promise<unknown>,
    ) => {
      const row = {
        ...input.body,
        providerId: input.body.providerId ?? null,
        fastMode: !!input.body.fastMode,
      };
      return { row, value: commit ? await commit(row, () => undefined) : undefined };
    },
  ),
}));
vi.mock('drizzle-orm', () => ({
  and: (...conditions: unknown[]) => ({ and: conditions }),
  desc: (col: unknown) => ({ desc: col }),
  eq: (col: unknown, val: unknown) => ({ col, val }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    sqlText: strings.raw
      .map((part, i) => part + (i < values.length ? String(values[i]) : ''))
      .join(''),
  }),
}));
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [
      { isDestroyed: () => false, webContents: { send: mocks.webContentsSend } },
    ],
  },
}));
vi.mock('../../../device-link/broadcast-tap', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: mocks.tapWindowBroadcast,
}));
vi.mock('../../../logger', () => ({
  createLogger: () => mocks.logger,
  maskPath: (p: string) => p,
}));
const STABLE_ACCOUNT = vi.hoisted(() => ({}));
vi.mock('../../../localDb/client/current', () => ({
  getCurrentDbClientSnapshot: () => STABLE_ACCOUNT,
  getDbClient: () => ({
    tx: mocks.tx,
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: mocks.selectLimit,
            orderBy: () => ({ limit: mocks.selectLimit }),
          }),
        }),
      }),
      update: () => ({ set: mocks.updateSet }),
      insert: () => ({ values: mocks.insertValues }),
    },
  }),
}));
vi.mock('../../../localDb/schema', () => ({
  sessions: {
    id: 'sessions.id',
    workingDir: 'sessions.working_dir',
    workspaceKind: 'sessions.workspace_kind',
    source: 'sessions.source',
    imBotContextId: 'sessions.im_bot_context_id',
    imUserId: 'sessions.im_user_id',
    createdAt: 'sessions.created_at',
  },
}));
vi.mock('../../../localDb/ipc/piSubagentDeletion', () => ({
  retireDeletedPiSubagentState: mocks.retireDeletedPiSubagentState,
}));
vi.mock('../../../maker-host/session-provider-store', () => ({
  setSessionProvider: vi.fn(),
}));
vi.mock('../../defaultSessionSettings', () => ({
  getImDefaultEffortFor: vi.fn(() => 'high'),
  resolveImSessionDefaults: vi.fn(async () => ({
    agentKind: 'claude-code',
    model: 'claude-opus-4-8',
    effort: 'high',
    permissionMode: 'auto',
    fastMode: false,
    providerId: null,
  })),
}));

import { broadcastSessionCreated, broadcastSessionPatched } from '../sessionBroadcast';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';

bindImRuntimeFixture({ sessionCreated: broadcastSessionCreated, sessionPatched: broadcastSessionPatched });

import { createImSessionRepo, type ImSessionRow } from '../sessionRepo';
import { setSessionRouteLockImplementation } from '../../../localDb/sessionRouteLock';
import type { ImOrchestratorConfig, ImSessionNamespace } from '../types';

const routeLock = vi.fn(async <T>(_sessionId: string, task: () => Promise<T>): Promise<T> =>
  task(),
) as SessionRouteLockMock;

beforeEach(() => {
  routeLock.mockClear();
  routeLock.mockImplementation(async (_sessionId, task) => task());
  setSessionRouteLockImplementation(routeLock);
});

afterEach(() => {
  setSessionRouteLockImplementation(null);
});

const ns: ImSessionNamespace = {
  source: 'feishu',
  sessionIdFor: (bot: string, user: string) => `feishu_${bot}_${user}`,
  defaultTitle: () => '飞书',
  ensureWorkingDir: () => '/tmp/im-working-dir/bot',
  extraInsertColumns: (bot: string, user: string) => ({
    feishuBotAppId: bot,
    feishuOpenId: user,
  }),
} as unknown as ImSessionNamespace;

function dbRow(status: 'active' | 'archived' | 'deleted') {
  return {
    id: 'feishu_bot_user',
    status,
    agentKind: 'cc',
    workingDir: '/tmp/im-working-dir/bot',
    model: 'claude-opus-4-8',
    effort: 'high',
    permissionMode: 'auto',
    fastMode: false,
    sdkSessionId: 'sdk-ctx-1',
    providerId: null,
  };
}

function makeRepo() {
  return createImSessionRepo({ agentKind: 'claude-code' } as ImOrchestratorConfig, ns);
}

describe('sessionRepo.findActiveSession 软删行复活(#748)', () => {
  beforeEach(() => {
    mocks.updateSet.mockClear();
    mocks.updateWhere.mockClear();
    mocks.insertValues.mockClear();
    mocks.insertConflict.mockClear();
    mocks.webContentsSend.mockClear();
    mocks.tapWindowBroadcast.mockClear();
    mocks.selectLimit.mockReset();
    mocks.selectLimit.mockResolvedValue([]);
    mocks.retireDeletedPiSubagentState.mockClear();
    mocks.tx.mockClear();
  });

  it.each(['archived', 'deleted'] as const)(
    '%s 残留行复活为 active 并返回,保留 sdkSessionId 上下文',
    async (status) => {
      mocks.selectLimit.mockResolvedValue([dbRow(status)]);
      const row = await makeRepo().findActiveSession('bot', 'user');

      expect(row).not.toBeNull();
      expect(row!.id).toBe('feishu_bot_user');
      expect(row!.sdkSessionId).toBe('sdk-ctx-1');
      expect(mocks.updateSet).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'active', userSendAt: expect.any(Number) }),
      );
      const setArg = mocks.updateSet.mock.calls[0][0] as Record<string, unknown>;
      expect(setArg).not.toHaveProperty('sdkSessionId');
      expect(setArg).not.toHaveProperty('model');
      expect(setArg).not.toHaveProperty('permissionMode');
      expect(mocks.updateWhere).toHaveBeenCalledTimes(1);
      expect(mocks.updateWhere).toHaveBeenCalledWith({
        col: 'sessions.id',
        val: 'feishu_bot_user',
      });
      expect(mocks.webContentsSend).toHaveBeenCalledWith('local-db:sessions:created', {
        sessionId: 'feishu_bot_user',
      });
      expect(mocks.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:created', {
        sessionId: 'feishu_bot_user',
      });
      expect(routeLock).toHaveBeenCalledWith('feishu_bot_user', expect.any(Function));
      if (status === 'deleted') {
        expect(mocks.retireDeletedPiSubagentState).toHaveBeenCalledWith('feishu_bot_user');
      } else {
        expect(mocks.retireDeletedPiSubagentState).not.toHaveBeenCalled();
      }
    },
  );

  it('keeps a plugin-engine task row on its own engine on every read', async () => {
    const acpRow = { ...dbRow('active'), agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro' };
    mocks.selectLimit.mockResolvedValue([acpRow]);
    const repo = makeRepo();
    for (const row of [
      await repo.peekSessionById('feishu_bot_user'),
      await repo.peekSession('bot', 'user'),
      await repo.findActiveSession('bot', 'user'),
    ]) {
      expect(row).toMatchObject({ agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro' });
    }
  });

  it('active 行直接返回,不发 update 不广播', async () => {
    mocks.selectLimit.mockResolvedValue([dbRow('active')]);
    const row = await makeRepo().findActiveSession('bot', 'user');

    expect(row).not.toBeNull();
    expect(mocks.updateSet).not.toHaveBeenCalled();
    expect(mocks.webContentsSend).not.toHaveBeenCalled();
  });

  it('无行返回 null,不发 update', async () => {
    const row = await makeRepo().findActiveSession('bot', 'user');

    expect(row).toBeNull();
    expect(mocks.updateSet).not.toHaveBeenCalled();
  });
});

const preparedDefaults: ImSessionRow = {
  id: 'feishu_bot_user',
  agentKind: 'claude-code',
  workingDir: '/tmp/im-working-dir/bot',
  model: 'claude-opus-4-8',
  effort: 'high',
  permissionMode: 'auto',
  fastMode: false,
  sdkSessionId: null,
  providerId: null,
};

describe('sessionRepo.createSession upsert 兜竞态(#748)', () => {
  beforeEach(() => {
    mocks.insertValues.mockClear();
    mocks.insertConflict.mockClear();
    mocks.selectLimit.mockReset();
    mocks.selectLimit.mockResolvedValue([]);
    mocks.retireDeletedPiSubagentState.mockClear();
  });

  it('冲突撞到 deleted 残留行时先撤回墓碑再 upsert', async () => {
    mocks.selectLimit.mockResolvedValue([dbRow('deleted')]);
    await makeRepo().createSession('bot', 'user', undefined, preparedDefaults);
    expect(mocks.retireDeletedPiSubagentState).toHaveBeenCalledWith('feishu_bot_user');
  });

  it('INSERT 带 onConflictDoUpdate:冲突时只翻 status/渠道列,不碰上下文列', async () => {
    await makeRepo().createSession('bot', 'user', undefined, preparedDefaults);

    expect(mocks.insertValues).toHaveBeenCalledTimes(1);
    expect(routeLock).toHaveBeenCalledWith('feishu_bot_user', expect.any(Function));
    expect(mocks.insertConflict).toHaveBeenCalledTimes(1);
    const conflictArg = mocks.insertConflict.mock.calls[0][0] as {
      target: unknown;
      set: Record<string, unknown>;
    };
    expect(conflictArg.set).toMatchObject({
      status: 'active',
      source: 'feishu',
      feishuBotAppId: 'bot',
      feishuOpenId: 'user',
    });
    expect(conflictArg.set).not.toHaveProperty('sdkSessionId');
    expect(conflictArg.set).not.toHaveProperty('model');
    expect(conflictArg.set).not.toHaveProperty('effort');
    expect(conflictArg.set).not.toHaveProperty('permissionMode');
    expect(conflictArg.set).not.toHaveProperty('title');
  });

  it('upsert 后以 DB 持久化行为准返回:冲突分支保留的上下文/设置不被 defaults 顶掉', async () => {
    mocks.selectLimit.mockResolvedValue([
      { ...dbRow('active'), model: 'old-model', effort: 'low', sdkSessionId: 'sdk-ctx-1' },
    ]);
    const result = await makeRepo().createSession('bot', 'user', undefined, preparedDefaults);

    expect(result.sdkSessionId).toBe('sdk-ctx-1');
    expect(result.model).toBe('old-model');
    expect(result.effort).toBe('low');
    expect(result.agentKind).toBe('claude-code');
  });

  it('回读为空(极端竞态行被删)时回落 prepared defaults,不抛错', async () => {
    const result = await makeRepo().createSession('bot', 'user', undefined, preparedDefaults);

    expect(result).toEqual(preparedDefaults);
  });
});

describe('sessionRepo workspaceKind(渠道声明 dialogue 归组时)', () => {
  const dialogueNs = { ...ns, workspaceKind: 'dialogue' } as unknown as ImSessionNamespace;

  function makeDialogueRepo() {
    return createImSessionRepo({ agentKind: 'claude-code' } as ImOrchestratorConfig, dialogueNs, {
      projectSwitching: true,
    });
  }

  function makePlainDialogueRepo() {
    return createImSessionRepo({ agentKind: 'claude-code' } as ImOrchestratorConfig, dialogueNs);
  }

  beforeEach(() => {
    mocks.updateSet.mockClear();
    mocks.insertValues.mockClear();
    mocks.insertConflict.mockClear();
    mocks.selectLimit.mockReset();
    mocks.selectLimit.mockResolvedValue([]);
  });

  it('新行直接落 workspaceKind=dialogue, 冲突分支改成带判据的 CASE', async () => {
    await makeDialogueRepo().createSession('bot', 'user', undefined, preparedDefaults);

    const values = mocks.insertValues.mock.calls[0][0] as Record<string, unknown>;
    expect(values.workspaceKind).toBe('dialogue');

    const conflictArg = mocks.insertConflict.mock.calls[0][0] as {
      set: Record<string, { sqlText: string }>;
    };
    const setSql = conflictArg.set.workspaceKind.sqlText;
    expect(setSql).toContain('case when');
    expect(setSql).toContain('sessions.working_dir');
    expect(setSql).toContain('/tmp/im-working-dir/bot');
    expect(setSql).toContain('dialogue');
    expect(setSql).toContain("else 'project'");
  });

  it('没有 /project 的渠道照旧直写渠道归属, 不按路径判', async () => {
    await makePlainDialogueRepo().createSession('bot', 'user', undefined, preparedDefaults);

    const conflictArg = mocks.insertConflict.mock.calls[0][0] as {
      set: Record<string, unknown>;
    };
    expect(conflictArg.set.workspaceKind).toBe('dialogue');
  });

  it('软删行复活时按同一判据校正 workspaceKind', async () => {
    mocks.selectLimit.mockResolvedValue([dbRow('archived')]);
    await makeDialogueRepo().findActiveSession('bot', 'user');

    expect(mocks.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'active',
        workspaceKind: expect.objectContaining({
          sqlText: expect.stringContaining('case when'),
        }),
      }),
    );
  });

  it('渠道未声明 workspaceKind 时不写该列(保持默认 project 语义)', async () => {
    await makeRepo().createSession('bot', 'user', undefined, preparedDefaults);

    const values = mocks.insertValues.mock.calls[0][0] as Record<string, unknown>;
    expect(values).not.toHaveProperty('workspaceKind');
    const conflictArg = mocks.insertConflict.mock.calls[0][0] as {
      set: Record<string, unknown>;
    };
    expect(conflictArg.set).not.toHaveProperty('workspaceKind');
  });
});

describe('sessionRepo.prepareNewSession 权限档覆写钩子', () => {
  function makeRepoWithPermissionHook(mode: string | null) {
    const hookNs = {
      ...ns,
      permissionModeFor: () => mode,
    } as unknown as ImSessionNamespace;
    return createImSessionRepo({ agentKind: 'claude-code' } as ImOrchestratorConfig, hookNs);
  }

  it('钩子返回权限档时覆写 resolveImSessionDefaults 的默认档(可宽可紧)', async () => {
    const row = await makeRepoWithPermissionHook('bypassPermissions').prepareNewSession(
      'bot',
      'g/oc_chat1/omt_t1',
    );

    expect(row.permissionMode).toBe('bypassPermissions');
  });

  it('钩子返回 null(私聊)时保持渠道默认档', async () => {
    const row = await makeRepoWithPermissionHook(null).prepareNewSession('bot', 'ou_owner');

    expect(row.permissionMode).toBe('auto');
  });
});

describe('sessionRepo.createFreshSession', () => {
  it('creates a new Telegram task from current defaults, preserves the project, and archives the old task', async () => {
    const telegramNs: ImSessionNamespace = {
      source: 'telegram',
      createTaskOnNew: true,
      sessionIdFor: () => 'telegram_bot_user',
      defaultTitle: () => 'Telegram',
      workspaceKind: 'dialogue',
      ensureWorkingDir: () => '/tmp/telegram',
      extraInsertColumns: (bot, user) => ({ imBotContextId: bot, imUserId: user }),
    };
    const old = {
      ...dbRow('active'),
      id: 'old-task',
      source: 'telegram',
      workingDir: '/projects/current',
      workspaceKind: 'project' as const,
      imBotContextId: 'bot',
      imUserId: 'user',
      createdAt: 1,
    };
    const prepared: ImSessionRow = {
      ...preparedDefaults,
      id: 'telegram_bot_user',
      agentKind: 'pi',
      model: 'grok-4.6',
      providerId: 'xai',
      permissionMode: 'bypassPermissions',
      workingDir: '/tmp/telegram',
      defaultRouteFingerprint: 'fp-telegram',
    };
    mocks.selectLimit.mockResolvedValueOnce([old]);
    const repo = createImSessionRepo(
      { agentKind: 'claude-code' } as ImOrchestratorConfig,
      telegramNs,
      { projectSwitching: true },
    );

    const result = await repo.createFreshSession!('bot', 'user', undefined, prepared);

    expect(result.previous?.id).toBe('old-task');
    expect(result.current.id).not.toBe('old-task');
    expect(mocks.tx).toHaveBeenCalledWith(
      'im.rotateSession',
      expect.objectContaining({
        previousSessionId: 'old-task',
        detachBinding: null,
        session: expect.objectContaining({
          id: result.current.id,
          agentKind: 'pi',
          model: 'grok-4.6',
          providerId: 'xai',
          permissionMode: 'bypassPermissions',
          workingDir: '/projects/current',
          workspaceKind: 'project',
          imBotContextId: 'bot',
          imUserId: 'user',
        }),
      }),
    );
    const rotateCall = (mocks.tx.mock.calls as unknown as Array<[string, unknown]>).find(
      ([name]) => name === 'im.rotateSession',
    );
    const rotated = rotateCall?.[1] as { session: { imDefaultRoute: string | null; effort: string } };
    expect(JSON.parse(rotated.session.imDefaultRoute!)).toEqual({
      v: 1,
      fp: 'fp-telegram',
      route: { agentKind: 'pi', model: 'grok-4.6', providerId: 'xai', effort: rotated.session.effort },
    });
    expect(routeLock).toHaveBeenCalledWith('telegram_bot_user', expect.any(Function));
    expect(routeLock).toHaveBeenCalledWith('old-task', expect.any(Function));
  });
});
