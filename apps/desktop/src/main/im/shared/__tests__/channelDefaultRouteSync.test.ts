import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fingerprint: vi.fn(() => 'fp-new'),
  resolveDefaults: vi.fn(),
  rawDefault: vi.fn(),
  listProviders: vi.fn(async (): Promise<unknown[] | null> => []),
  applyRoute: vi.fn(),
  readPendingRoute: vi.fn(() => undefined as unknown),
  cancelPending: vi.fn(),
  ownerScopeKey: vi.fn((): string => 'owner-1'),
  boundaryPending: vi.fn((): boolean => false),
  modelGroupBinding: vi.fn(async (_id: string): Promise<unknown> => null),
  chatSettings: vi.fn((..._args: unknown[]): unknown => null),
  chatSettingsList: vi.fn((): unknown[] => []),
  unbindModelGroup: vi.fn((_id: string) => undefined),
}));

vi.mock('../../../model-groups/sessionBindings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../model-groups/sessionBindings')>()),
  readModelGroupBindingForDispatch: mocks.modelGroupBinding,
  unbindModelGroupSession: mocks.unbindModelGroup,
}));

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
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/tmp/never-used-here' },
}));
vi.mock('../../../device-link/broadcast-tap', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  maskPath: (p: string) => p,
}));
vi.mock('../../../maker-host/session-provider-store', () => ({
  setSessionProvider: vi.fn(),
}));
vi.mock('../../../maker-host/createDesktopProviderService', () => ({
  getDesktopProviderService: () => ({ listProviders: mocks.listProviders }),
}));
vi.mock('@cindy/model-providers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cindy/model-providers')>()),
  effectiveSourceIdForModel: vi.fn(() => 'xd'),
}));
vi.mock('../../defaultSessionSettings', () => ({
  getImDefaultEffortFor: vi.fn(() => 'high'),
  readImDefaultSettingsFingerprint: mocks.fingerprint,
  readImRawDefaultRoute: mocks.rawDefault,
  resolveImSessionDefaults: mocks.resolveDefaults,
}));
vi.mock('../../../maker-ipc/register', () => ({
  acquirePendingAgentSwitchForImSend: vi.fn(async (_id: string, sync: () => Promise<void>) => {
    await sync();
    return () => {};
  }),
  applySessionRouteUnderSendLock: mocks.applyRoute,
  readPendingAgentSwitchRoute: mocks.readPendingRoute,
  cancelPendingAgentSwitchForSession: mocks.cancelPending,
}));
vi.mock('../../../maker-ipc/sendToSessionLock', () => ({
  withSendToSessionLock: async <T>(_id: string, run: () => Promise<T>) => run(),
}));
vi.mock('../../../appSessionState.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../appSessionState.js')>()),
  activeOwnerScopeKey: mocks.ownerScopeKey,
  isAppSessionBoundaryPending: mocks.boundaryPending,
}));

let db: ReturnType<typeof drizzle>;
vi.mock('../../../localDb/client/current', () => {
  const account = {};
  return { getDbClient: () => ({ drizzle: db }), getCurrentDbClientSnapshot: () => account };
});

vi.mock('../chatSettingsStore', () => ({ readImChatSettings: mocks.chatSettings, listImChatSettings: mocks.chatSettingsList }));

const { botSessionLinks, sessions } = await import('../../../localDb/schema');
const {
  backfillLegacyImDefaultRoutes,
  backfillLegacyImDefaultRoutesAtStartup,
  createImChannelDefaultRouteSync,
  createDefaultRouteFollower,
  resetImSessionToChannelDefaults,
} = await import('../channelDefaultRouteSync');
const { markImSessionManualRouteOverride } = await import('../manualRouteOverride');
const { registerModelGroupStartBridge } = await import('../../../model-groups/startBridge');
const { followImDefaultsForTasks, listImExistingTasks } = await import('../existingTasksCore');
const { setImProjectPorts } = await import('../imProjectPorts');
const { buildImDefaultRouteRecord, buildImManualRouteOverrideRecord, parseImDefaultRouteRecord } = await import('../channelDefaultRoute');
import type { ImDefaultRoute } from '../channelDefaultRoute';
import type { ImOrchestratorConfig } from '../types';

import * as control from '../../../maker-ipc/register';
import { createDrizzleProxy } from '../../../localDb/client/drizzleProxy';
import { getDesktopProviderService } from '../../../maker-host/createDesktopProviderService';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';

bindImRuntimeFixture({
  sessionControl: control,
  listProviders: allowSideEffects => getDesktopProviderService().listProviders({ allowSideEffects }),
});

const CONFIG = { agentKind: 'claude-code' } as ImOrchestratorConfig;
const OLD: ImDefaultRoute = { agentKind: 'claude-code', model: 'claude-opus-4-8', providerId: null, effort: 'xhigh' };
const NEW: ImDefaultRoute = { agentKind: 'codex', model: 'gpt-5.5', providerId: 'openai', effort: 'high' };

function createTableSql(table: typeof sessions | typeof botSessionLinks = sessions): string {
  const config = getTableConfig(table);
  const cols = config.columns.map((col) => {
    const parts = [`"${col.name}"`, col.getSQLType()];
    if (col.primary) parts.push('PRIMARY KEY');
    if (col.notNull) parts.push('NOT NULL');
    const dflt = col.default;
    if (dflt !== undefined && typeof dflt !== 'object') {
      parts.push(`DEFAULT ${typeof dflt === 'string' ? `'${dflt}'` : Number(dflt)}`);
    }
    return parts.join(' ');
  });
  return `CREATE TABLE "${config.name}" (${cols.join(', ')})`;
}

function dbAgentKind(kind: ImDefaultRoute['agentKind']): string {
  return kind === 'claude-code' ? 'cc' : kind;
}

async function insertTask(
  id: string,
  route: ImDefaultRoute,
  opts: {
    source?: string;
    record?: string | null;
    remoteHostId?: string | null;
    marker?: boolean;
    status?: 'active' | 'archived' | 'deleted';
    fastMode?: boolean;
  } = {},
): Promise<void> {
  const source = opts.source ?? 'feishu';
  const marker = opts.marker !== false;
  await db.insert(sessions).values({
    id,
    title: id,
    status: opts.status ?? 'active',
    agentKind: dbAgentKind(route.agentKind),
    model: route.model,
    providerId: route.providerId,
    agentDeviceId: route.agentDeviceId ?? null,
    effort: route.effort,
    fastMode: opts.fastMode === true,
    permissionMode: 'auto',
    workingDir: '/tmp/im',
    source,
    remoteHostId: opts.remoteHostId ?? null,
    imDefaultRoute: opts.record === undefined ? buildImDefaultRouteRecord('fp-old', OLD) : opts.record,
    ...(source === 'feishu'
      ? marker ? { feishuBotAppId: 'cli_bot', feishuOpenId: 'ou_user' } : {}
      : marker ? { imBotContextId: 'bot', imUserId: 'user' } : {}),
    createdAt: 1,
    updatedAt: 1,
  } as typeof sessions.$inferInsert);
}

async function rowOf(id: string) {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, id));
  return row!;
}

async function setRoute(id: string, route: ImDefaultRoute): Promise<void> {
  await db
    .update(sessions)
    .set({
      agentKind: dbAgentKind(route.agentKind),
      model: route.model,
      providerId: route.providerId,
      agentDeviceId: route.agentDeviceId ?? null,
      effort: route.effort as typeof sessions.$inferInsert.effort,
    })
    .where(eq(sessions.id, id));
}

function sync(isRouteUsable = vi.fn(async () => true)) {
  return createImChannelDefaultRouteSync({ source: 'feishu', config: CONFIG, isRouteUsable });
}

beforeEach(() => {
  vi.clearAllMocks();
  const raw = new Database(':memory:');
  raw.exec(createTableSql());
  raw.exec(createTableSql(botSessionLinks));
  db = drizzle(raw);
  mocks.fingerprint.mockReset().mockReturnValue('fp-new');
  mocks.rawDefault.mockReset().mockReturnValue(OLD);
  mocks.readPendingRoute.mockReset().mockReturnValue(undefined);
  mocks.listProviders.mockReset().mockResolvedValue([]);
  mocks.resolveDefaults.mockReset().mockResolvedValue({ ...NEW, permissionMode: 'auto', fastMode: false, fingerprint: 'fp-new' });
  mocks.ownerScopeKey.mockReset().mockReturnValue('owner-1');
  mocks.boundaryPending.mockReset().mockReturnValue(false);
  mocks.modelGroupBinding.mockReset().mockResolvedValue(null);
  mocks.chatSettings.mockReset().mockReturnValue(null);
  mocks.unbindModelGroup.mockReset();
  mocks.applyRoute.mockReset();
  mocks.cancelPending.mockReset();
  mocks.applyRoute.mockImplementation(async (id: string, route: ImDefaultRoute) => {
    await setRoute(id, route);
    return 'applied';
  });
});

describe('syncUnderLock', () => {
  it('群任务跟随这个群的固定模型, 私聊任务仍跟随渠道设置', async () => {
    const GROUP: ImDefaultRoute = { agentKind: 'codex', model: 'gpt-6.2-sol', providerId: null, effort: 'low' };
    await insertTask('group', OLD);
    await db.update(sessions).set({ feishuOpenId: 'g/oc_1/omt_t' }).where(eq(sessions.id, 'group'));
    await insertTask('dm', OLD);
    mocks.fingerprint.mockImplementation((...args: unknown[]) => (args[1] ? 'fp-group' : 'fp-new'));
    mocks.resolveDefaults.mockImplementation(async (...args: unknown[]) =>
      args[3] ? { ...GROUP, fingerprint: 'fp-group' } : { ...NEW, fingerprint: 'fp-new' });
    const routeOverrideFor = vi.fn((_bot: string, user: string) =>
      user.startsWith('g/oc_1') ? { ...GROUP, agentDeviceId: null, effort: 'low' as const, agentKind: 'codex' as const } : null);
    const follower = createImChannelDefaultRouteSync({
      source: 'feishu',
      config: CONFIG,
      isRouteUsable: vi.fn(async () => true),
      routeOverrideFor,
    });

    await follower.syncUnderLock('group');
    await follower.syncUnderLock('dm');

    expect(routeOverrideFor).toHaveBeenCalledWith('cli_bot', 'g/oc_1/omt_t');
    expect((await rowOf('group')).model).toBe(GROUP.model);
    expect(parseImDefaultRouteRecord((await rowOf('group')).imDefaultRoute)?.fp).toBe('fp-group');
    expect((await rowOf('dm')).model).toBe(NEW.model);
  });

  it('leaves the next turn to the saved user route when the channel default changed', async () => {
    await insertTask('t1', OLD);
    const choice = JSON.stringify({ schema: 1, revision: 'r1', kind: 'route', selection: { type: 'route', id: 'user-route' }, options: {} });
    await db.update(sessions).set({ pendingModelChoice: choice }).where(eq(sessions.id, 't1'));
    const follower = sync();
    expect(await follower.previewSwitchTarget('t1')).toBeNull();
    expect(await follower.syncUnderLock('t1')).toBe(false);
    expect(await rowOf('t1')).toMatchObject({ model: OLD.model, pendingModelChoice: choice });
  });

  it.each(['telegram', 'discord', 'wecom', 'dingtalk'] as const)('uses the saved %s lane when choosing a follow-up model', async (source) => {
    await insertTask('group', OLD, { source });
    await db.update(sessions).set({ imUserId: 'group-lane' }).where(eq(sessions.id, 'group'));
    const groupRoute = { ...NEW, model: 'group-model' };
    mocks.fingerprint.mockImplementation((...args: unknown[]) => args[1] ? 'fp-group' : 'fp-new');
    mocks.resolveDefaults.mockImplementation(async (...args: unknown[]) =>
      args[3] ? { ...groupRoute, fingerprint: 'fp-group' } : { ...NEW, fingerprint: 'fp-new' });
    const follower = createImChannelDefaultRouteSync({
      source,
      config: CONFIG,
      isRouteUsable: async () => true,
      routeOverrideFor: (botId, userId) =>
        botId === 'bot' && userId === 'group-lane'
          ? { ...groupRoute, effort: 'low', agentDeviceId: null }
          : null,
    });

    await follower.syncUnderLock('group');

    expect((await rowOf('group')).model).toBe(groupRoute.model);
  });

  it('群任务在绑定项目目录里时跟随项目设置, 留在对话目录里的仍跟随渠道', async () => {
    const PROJECT: ImDefaultRoute = { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic', effort: 'xhigh' };
    await insertTask('in-project', OLD);
    await db.update(sessions).set({ feishuOpenId: 'g/oc_1', workingDir: '/proj/cindy' }).where(eq(sessions.id, 'in-project'));
    await insertTask('in-dialogue', OLD);
    await db.update(sessions).set({ feishuOpenId: 'g/oc_1/omt_t' }).where(eq(sessions.id, 'in-dialogue'));
    mocks.resolveDefaults.mockResolvedValue({ ...NEW, fingerprint: 'fp-new' });
    const resolveProject = vi.fn(async () => ({
      ...PROJECT,
      effort: 'xhigh' as const,
      agentDeviceId: null,
      permissionMode: 'bypassPermissions' as const,
      fastMode: false,
      fingerprint: 'fp-project',
    }));
    const laneProjectDefaultsFor = vi.fn((_bot: string, _user: string, dir: string) =>
      dir === '/proj/cindy' ? { fingerprint: 'fp-project', permissionMode: 'bypassPermissions' as const, resolve: resolveProject } : null);
    const follower = createImChannelDefaultRouteSync({
      source: 'feishu',
      config: CONFIG,
      isRouteUsable: vi.fn(async () => true),
      laneProjectDefaultsFor,
    });

    await follower.syncUnderLock('in-project');
    await follower.syncUnderLock('in-dialogue');

    expect(laneProjectDefaultsFor).toHaveBeenCalledWith('cli_bot', 'g/oc_1', '/proj/cindy');
    expect((await rowOf('in-project')).model).toBe(PROJECT.model);
    expect(parseImDefaultRouteRecord((await rowOf('in-project')).imDefaultRoute)?.fp).toBe('fp-project');
    expect((await rowOf('in-dialogue')).model).toBe(NEW.model);
    resolveProject.mockClear();
    await follower.syncUnderLock('in-project');
    expect(resolveProject).not.toHaveBeenCalled();
  });

  it('rechecks an automatic default after catalog changes without replacing manual task choices', async () => {
    mocks.fingerprint.mockReturnValue('automatic-intent');
    await insertTask('following', OLD, { record: buildImDefaultRouteRecord('resolved-old', OLD) });
    await insertTask('manual', NEW, { record: buildImDefaultRouteRecord('resolved-old', OLD) });
    mocks.resolveDefaults.mockResolvedValue({ ...OLD, fingerprint: 'resolved-old' });
    await sync().syncUnderLock('following');
    expect(mocks.applyRoute).not.toHaveBeenCalled();
    mocks.resolveDefaults.mockResolvedValue({ ...NEW, fingerprint: 'resolved-new' });
    await sync().syncUnderLock('following');
    expect((await rowOf('following')).model).toBe(NEW.model);
    expect(mocks.applyRoute).toHaveBeenCalledTimes(1);
    await sync().syncUnderLock('manual');
    expect(mocks.applyRoute).toHaveBeenCalledTimes(1);
    expect((await rowOf('manual')).model).toBe(NEW.model);
  });
  it('Auto 被服务端挪到另一家 Cindy 来源、任务已跟过去时，仍算在跟随渠道默认', async () => {
    const auto = 'auto/group-1';
    const view = (id: string, source: string, models: string[]) => ({
      id,
      name: id,
      source,
      connected: true,
      agents: ['pi'],
      auth: { method: 'managed' },
      access: { kind: 'managed' },
      routing: { pi: { upstream: 'https://example.invalid', authStrategy: 'api-key-header' } },
      models: {
        pi: models.map((model) => ({
          id: model,
          name: model,
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
        })),
      },
    });
    mocks.listProviders.mockResolvedValue([
      view('xd', 'builtin', [auto]),
      view('org-pool', 'organization', ['pool-model']),
    ]);
    const saved: ImDefaultRoute = {
      agentKind: 'pi',
      model: auto,
      providerId: 'org-pool',
      effort: 'high',
    };
    const moved: ImDefaultRoute = { ...saved, providerId: 'xd' };
    await insertTask('t1', moved, { record: buildImDefaultRouteRecord('fp-old', saved) });
    mocks.resolveDefaults.mockResolvedValue({
      ...moved,
      permissionMode: 'auto',
      fastMode: false,
      fingerprint: 'fp-new',
    });
    await sync().syncUnderLock('t1');

    expect(mocks.applyRoute).not.toHaveBeenCalled();
    const record = parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute);
    expect(record?.manual).toBeFalsy();
    expect(record).toMatchObject({ fp: 'fp-new', route: moved });
  });

  it('moves a following task to a share and back even when provider and model are identical', async () => {
    await insertTask('t1', OLD);
    const shared = { ...OLD, agentDeviceId: 'share:owner' };
    mocks.resolveDefaults.mockResolvedValue({ ...shared, fingerprint: 'fp-new' });
    await sync().syncUnderLock('t1');
    expect((await rowOf('t1')).agentDeviceId).toBe('share:owner');
    expect(parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute)?.route).toEqual(shared);
    mocks.fingerprint.mockReturnValue('fp-back');
    mocks.resolveDefaults.mockResolvedValue({ ...OLD, fingerprint: 'fp-back' });
    await sync().syncUnderLock('t1');
    expect((await rowOf('t1')).agentDeviceId).toBeNull();
    expect(mocks.applyRoute).toHaveBeenLastCalledWith('t1', { ...OLD, agentDeviceId: null, fastMode: false }, 'claude-code', null);
  });
  it('switches a following task and records the read-back route under the new fingerprint', async () => {
    await insertTask('t1', OLD);
    await expect(sync().syncUnderLock('t1')).resolves.toBe(false);

    expect(mocks.applyRoute).toHaveBeenCalledWith('t1', { ...NEW, agentDeviceId: null, fastMode: false }, 'claude-code', null);
    const record = parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute);
    expect(record).toEqual({ v: 1, fp: 'fp-new', route: NEW });
  });

  it('records what actually landed when the switch re-routed the provider', async () => {
    await insertTask('t1', OLD);
    mocks.applyRoute.mockImplementation(async (id: string, route: ImDefaultRoute) => {
      await setRoute(id, { ...route, providerId: 'openai-copy' });
      return 'applied';
    });
    await sync().syncUnderLock('t1');

    const record = parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute);
    expect(record?.route.providerId).toBe('openai-copy');
  });

  it('keeps the old fingerprint and remembers the pending target while the runtime is busy', async () => {
    await insertTask('t1', OLD);
    mocks.applyRoute.mockResolvedValue('staged');
    await expect(sync().syncUnderLock('t1')).resolves.toBe(true);

    const record = parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute);
    expect(record).toEqual({ v: 1, fp: 'fp-old', route: OLD, pendingRoute: NEW, pendingFp: 'fp-new' });
  });

  it('keeps the task\'s own Fast setting when following the new default', async () => {
    await insertTask('t1', OLD, { fastMode: true });
    await sync().syncUnderLock('t1');

    expect(mocks.applyRoute).toHaveBeenCalledWith('t1', { ...NEW, agentDeviceId: null, fastMode: true }, 'claude-code', null);
  });

  it('still defers the generic apply when the staged claim write fails', async () => {
    await insertTask('t1', OLD);
    mocks.readPendingRoute.mockReturnValueOnce(undefined).mockReturnValue(NEW);
    mocks.applyRoute.mockImplementation(async () => {
      db = { update: () => { throw new Error('db closed') } } as never;
      return 'staged';
    });

    await expect(sync().syncUnderLock('t1')).resolves.toBe(true);
  });

  it('remembers the staged intent as registered, then does not re-register it', async () => {
    await insertTask('t1', OLD);
    const rerouted: ImDefaultRoute = { ...NEW, providerId: 'openai-copy' };
    mocks.applyRoute.mockResolvedValue('staged');
    mocks.readPendingRoute
      .mockReturnValueOnce(undefined)
      .mockReturnValue({ ...rerouted, rev: 5 });
    await sync().syncUnderLock('t1');

    expect(parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-old',
      route: OLD,
      pendingRoute: rerouted,
      pendingFp: 'fp-new',
      pendingRev: 5,
    });
    mocks.applyRoute.mockClear();
    await sync().syncUnderLock('t1');
    expect(mocks.applyRoute).toHaveBeenCalledTimes(1);
    expect(mocks.applyRoute).toHaveBeenCalledWith('t1', null, 'claude-code');
    expect(parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute)?.pendingRoute).toEqual(rerouted);

    mocks.applyRoute.mockImplementationOnce(async (id: string) => {
      await setRoute(id, rerouted);
      return 'applied';
    });
    await sync().syncUnderLock('t1');
    expect(parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-new',
      route: rerouted,
    });
  });

  it('clears its stale claim but leaves the intent alone when the user re-picked the same route', async () => {
    await insertTask('t1', OLD, {
      record: buildImDefaultRouteRecord('fp-old', OLD, { route: NEW, fp: 'fp-new', rev: 3 }),
    });
    mocks.readPendingRoute.mockReturnValue({ ...NEW, rev: 4 });
    await sync().syncUnderLock('t1');

    expect(mocks.applyRoute).not.toHaveBeenCalled();
    expect(mocks.cancelPending).not.toHaveBeenCalled();
    expect((await rowOf('t1')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });

  it('withdraws its intent and restores the claim when the staged claim rewrite fails', async () => {
    await insertTask('t1', OLD);
    mocks.readPendingRoute.mockReturnValueOnce(undefined).mockReturnValue({ ...NEW, rev: 5 });
    mocks.applyRoute.mockResolvedValue('staged');
    const real = db;
    let updates = 0;
    db = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'update') {
          return (...args: unknown[]) => {
            updates += 1;
            if (updates === 2) throw new Error('database is locked');
            return (target.update as unknown as (...a: unknown[]) => unknown)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as typeof db;

    await expect(sync().syncUnderLock('t1')).resolves.toBe(true);
    db = real;

    expect(mocks.cancelPending).toHaveBeenCalledWith('t1');
    expect((await rowOf('t1')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });

  it('withdraws its staged intent without blocking when applying it fails', async () => {
    await insertTask('t1', OLD, {
      record: buildImDefaultRouteRecord('fp-old', OLD, { route: NEW, fp: 'fp-new' }),
    });
    mocks.readPendingRoute.mockReturnValue(NEW);
    mocks.applyRoute.mockRejectedValue(new Error('model window confirmation required'));
    await expect(sync().syncUnderLock('t1')).resolves.toBe(false);

    expect(mocks.applyRoute).toHaveBeenCalledWith('t1', null, 'claude-code');
    expect((await rowOf('t1')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });

  it('defers the generic apply when the catalog is unreadable and a system claim is live', async () => {
    await insertTask('t1', OLD, {
      record: buildImDefaultRouteRecord('fp-old', OLD, { route: NEW, fp: 'fp-new', rev: 5 }),
    });
    mocks.readPendingRoute.mockReturnValue({ ...NEW, rev: 5 });
    mocks.listProviders.mockResolvedValueOnce(null);

    await expect(sync().syncUnderLock('t1')).resolves.toBe(true);
    expect(mocks.resolveDefaults).not.toHaveBeenCalled();
    expect(mocks.applyRoute).not.toHaveBeenCalled();
  });

  it('does not defer on catalog failure when the live intent is not its own claim', async () => {
    await insertTask('t1', OLD, {
      record: buildImDefaultRouteRecord('fp-old', OLD, { route: NEW, fp: 'fp-new', rev: 5 }),
    });
    mocks.readPendingRoute.mockReturnValue({ ...NEW, rev: 6 });
    mocks.listProviders.mockResolvedValueOnce(null);

    await expect(sync().syncUnderLock('t1')).resolves.toBe(false);
  });

  it('leaves a task the user changed alone', async () => {
    await insertTask('t1', { ...OLD, model: 'claude-sonnet-5' });
    await sync().syncUnderLock('t1');

    expect(mocks.applyRoute).not.toHaveBeenCalled();
    expect((await rowOf('t1')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });

  describe('任务还绑在默认所用的智能路由上', () => {
    const ROUTE_ID = '2eb27b92-ca9e-492c-8957-990987deec29';
    const channelFp = JSON.stringify(['claude-code', [null, null, null], ROUTE_ID]);
    const hookFp = JSON.stringify(['hook', 'telegram', null, null, null, null, channelFp]);
    const moved: ImDefaultRoute = { ...OLD, model: 'claude-opus-5-5', providerId: 'anthropic' };
    const bound = (extra: Record<string, unknown> = {}) => ({
      selection: { type: 'route', id: ROUTE_ID }, pickedKey: 'cc\u0000anthropic\u0000claude-opus-5-5', at: 1, ...extra,
    });

    it.each([
      ['渠道默认', channelFp],
      ['官方机器人默认', hookFp],
      ['绑定项目的默认', `feishu-group-project:${hookFp}`],
    ])('额度用完自动换过模型后，%s一改仍跟过去', async (_name, fp) => {
      await insertTask('t1', moved, { record: buildImDefaultRouteRecord(fp, OLD) });
      mocks.modelGroupBinding.mockResolvedValue(bound());
      await sync().syncUnderLock('t1');

      expect((await rowOf('t1')).model).toBe(NEW.model);
      expect(parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute)).toEqual({ v: 1, fp: 'fp-new', route: NEW });
    });

    it.each([
      ['改绑到别的智能路由', bound({ selection: { type: 'route', id: 'another-route' } }), channelFp],
      ['单独调过推理强度', bound({ taskEffort: true, taskEffortLevel: 'low' }), channelFp],
      ['后来单独换过模型', bound({ pickedKey: 'codex\u0000openai\u0000gpt-5.5' }), channelFp],
      ['默认本来就是固定模型', bound(), 'fp-old'],
    ])('%s的任务仍保留自己的模型', async (_name, binding, fp) => {
      await insertTask('t1', moved, { record: buildImDefaultRouteRecord(fp, OLD) });
      mocks.modelGroupBinding.mockResolvedValue(binding);
      await sync().syncUnderLock('t1');

      expect(mocks.applyRoute).not.toHaveBeenCalled();
      expect((await rowOf('t1')).model).toBe(moved.model);
    });
  });

  it('never touches a task carrying the manual override marker', async () => {
    const tombstone = buildImManualRouteOverrideRecord(OLD);
    await insertTask('t1', OLD, { record: tombstone });
    await sync().syncUnderLock('t1');

    expect(mocks.resolveDefaults).not.toHaveBeenCalled();
    expect(mocks.applyRoute).not.toHaveBeenCalled();
    expect((await rowOf('t1')).imDefaultRoute).toBe(tombstone);
  });

  it('treats a pinned native source as the recorded implicit default', async () => {
    await insertTask('t1', { ...OLD, providerId: 'xd' });
    await sync().syncUnderLock('t1');

    expect(mocks.applyRoute).toHaveBeenCalled();
  });

  it('never blocks the message and restores the record when the switch fails', async () => {
    await insertTask('t1', OLD);
    mocks.applyRoute.mockRejectedValue(new Error('model window unknown'));
    await expect(sync().syncUnderLock('t1')).resolves.toBe(false);

    expect((await rowOf('t1')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
    expect((await rowOf('t1')).model).toBe(OLD.model);
  });

  it('keeps the current route when the new default is not usable', async () => {
    await insertTask('t1', OLD);
    await sync(vi.fn(async () => false)).syncUnderLock('t1');

    expect(mocks.applyRoute).not.toHaveBeenCalled();
    expect((await rowOf('t1')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });

  it('adopts the new fingerprint only when the task still runs the recorded route', async () => {
    await insertTask('t1', NEW, { record: buildImDefaultRouteRecord('fp-old', NEW) });
    await sync().syncUnderLock('t1');

    expect(mocks.applyRoute).not.toHaveBeenCalled();
    expect(parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute)).toEqual({ v: 1, fp: 'fp-new', route: NEW });
  });

  it('does not re-adopt a manual pick that happens to equal the new default', async () => {
    await insertTask('t1', NEW);
    await sync().syncUnderLock('t1');

    expect(mocks.applyRoute).not.toHaveBeenCalled();
    expect((await rowOf('t1')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });

  it('does nothing while the settings fingerprint is unchanged', async () => {
    await insertTask('t1', OLD);
    mocks.fingerprint.mockReturnValue('fp-old');
    await sync().syncUnderLock('t1');

    expect(mocks.resolveDefaults).not.toHaveBeenCalled();
    expect(mocks.applyRoute).not.toHaveBeenCalled();
  });

  it.each([
    ['another channel', { source: 'telegram' }],
    ['a desktop task', { source: 'desktop' }],
    ['a remote task', { remoteHostId: 'ssh-1' }],
    ['a task without channel markers (official hook)', { marker: false }],
    ['an archived task', { status: 'archived' as const }],
    ['a task without a record', { record: null }],
  ])('ignores %s', async (_label, opts) => {
    await insertTask('t1', OLD, opts);
    await sync().syncUnderLock('t1');

    expect(mocks.applyRoute).not.toHaveBeenCalled();
  });
});

describe('previewSwitchTarget', () => {
  it('returns the new default only when this message will switch to it', async () => {
    await insertTask('follow', OLD);
    await insertTask('manual', { ...OLD, model: 'claude-sonnet-5' });
    const s = sync();

    await expect(s.previewSwitchTarget('follow')).resolves.toEqual(NEW);
    await expect(s.previewSwitchTarget('manual')).resolves.toBeNull();
    await expect(sync(vi.fn(async () => false)).previewSwitchTarget('follow')).resolves.toBeNull();
    expect(mocks.applyRoute).not.toHaveBeenCalled();
    expect((await rowOf('follow')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });
});

describe('backfillLegacyImDefaultRoutes', () => {
  it('records only legacy tasks of this channel that still run the old default', async () => {
    mocks.resolveDefaults.mockResolvedValue({ ...OLD, permissionMode: 'auto', fastMode: false, fingerprint: 'fp-old' });
    mocks.fingerprint.mockReturnValue('fp-old');
    await insertTask('legacy-default', OLD, { record: null });
    await insertTask('legacy-pinned', { ...OLD, providerId: 'xd' }, { record: null });
    await insertTask('legacy-changed', { ...OLD, model: 'claude-sonnet-5' }, { record: null });
    await insertTask('legacy-other-channel', OLD, { record: null, source: 'telegram' });
    await insertTask('recorded', { ...OLD, model: 'claude-sonnet-5' });

    await expect(backfillLegacyImDefaultRoutes('feishu', CONFIG)).resolves.toBe(2);

    expect(parseImDefaultRouteRecord((await rowOf('legacy-default')).imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-old',
      route: OLD,
    });
    expect(parseImDefaultRouteRecord((await rowOf('legacy-pinned')).imDefaultRoute)?.route.providerId).toBe('xd');
    expect((await rowOf('legacy-changed')).imDefaultRoute).toBeNull();
    expect((await rowOf('legacy-other-channel')).imDefaultRoute).toBeNull();
    expect((await rowOf('recorded')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });

  it('keeps an effort-only manual change out when the old default still resolves to its own route', async () => {
    mocks.resolveDefaults.mockResolvedValue({ ...OLD, permissionMode: 'auto', fastMode: false, fingerprint: 'fp-old' });
    mocks.fingerprint.mockReturnValue('fp-old');
    await insertTask('legacy-effort-changed', { ...OLD, effort: 'low' }, { record: null });

    await expect(backfillLegacyImDefaultRoutes('feishu', CONFIG)).resolves.toBe(0);
    expect((await rowOf('legacy-effort-changed')).imDefaultRoute).toBeNull();
  });

  it('matches by the saved raw default when the old default fell back to another route', async () => {
    mocks.fingerprint.mockReturnValue('fp-old');
    mocks.rawDefault.mockReturnValue({ ...OLD, providerId: 'openai', effort: 'xhigh' });
    mocks.resolveDefaults.mockResolvedValue({ ...NEW, permissionMode: 'auto', fastMode: false, fingerprint: 'fp-old' });
    await insertTask('legacy-broken-default', { ...OLD, providerId: 'openai' }, { record: null });
    await insertTask('legacy-on-fallback', NEW, { record: null });
    await insertTask('legacy-off-raw', { ...OLD, providerId: 'other' }, { record: null });
    await insertTask('legacy-effort-only', { ...OLD, providerId: 'openai', effort: 'low' }, { record: null });

    await expect(backfillLegacyImDefaultRoutes('feishu', CONFIG)).resolves.toBe(2);

    expect(parseImDefaultRouteRecord((await rowOf('legacy-broken-default')).imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-old',
      route: { ...OLD, providerId: 'openai' },
    });
    expect((await rowOf('legacy-on-fallback')).imDefaultRoute).not.toBeNull();
    expect((await rowOf('legacy-off-raw')).imDefaultRoute).toBeNull();
    expect((await rowOf('legacy-effort-only')).imDefaultRoute).toBeNull();
  });

  it('matches by the saved raw default when the old default cannot be resolved at all', async () => {
    mocks.fingerprint.mockReturnValue('fp-old');
    mocks.resolveDefaults.mockRejectedValue(new Error('im default session has no enabled chat model'));
    await insertTask('legacy-default', OLD, { record: null });

    await expect(backfillLegacyImDefaultRoutes('feishu', CONFIG)).resolves.toBe(1);
    expect(parseImDefaultRouteRecord((await rowOf('legacy-default')).imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-old',
      route: OLD,
    });
  });

  it('leaves explicitly pinned historical landings alone even when the source later died', async () => {
    mocks.fingerprint.mockReturnValue('fp-old');
    mocks.rawDefault.mockReturnValue(OLD);
    mocks.resolveDefaults.mockResolvedValue({ ...OLD, permissionMode: 'auto', fastMode: false, fingerprint: 'fp-old' });
    await insertTask('legacy-pinned-dead', { ...OLD, providerId: 'dead-source' }, { record: null });
    await insertTask('legacy-pinned-live', { ...OLD, providerId: 'live-source' }, { record: null });

    await expect(backfillLegacyImDefaultRoutes('feishu', CONFIG)).resolves.toBe(0);

    expect((await rowOf('legacy-pinned-dead')).imDefaultRoute).toBeNull();
    expect((await rowOf('legacy-pinned-live')).imDefaultRoute).toBeNull();
  });

  it('reads and writes through the client captured at entry (owner boundary)', async () => {
    mocks.resolveDefaults.mockResolvedValue({ ...OLD, permissionMode: 'auto', fastMode: false, fingerprint: 'fp-old' });
    mocks.fingerprint.mockReturnValue('fp-old');
    await insertTask('legacy-default', OLD, { record: null });
    const realDb = db;
    const captured = { drizzle: realDb } as never;
    db = { select: () => { throw new Error('owner switched') }, update: () => { throw new Error('owner switched') } } as never;

    await expect(backfillLegacyImDefaultRoutes('feishu', CONFIG, captured)).resolves.toBe(1);
    db = realDb;

    expect(parseImDefaultRouteRecord((await rowOf('legacy-default')).imDefaultRoute)).not.toBeNull();
  });

  it('claims revivable archived tasks that still run the old default', async () => {
    mocks.resolveDefaults.mockResolvedValue({ ...OLD, permissionMode: 'auto', fastMode: false, fingerprint: 'fp-old' });
    mocks.fingerprint.mockReturnValue('fp-old');
    await insertTask('legacy-archived', OLD, { record: null, status: 'archived' });
    await insertTask('legacy-deleted', OLD, { record: null, status: 'deleted' });

    await expect(backfillLegacyImDefaultRoutes('feishu', CONFIG)).resolves.toBe(2);

    expect((await rowOf('legacy-archived')).imDefaultRoute).not.toBeNull();
    expect((await rowOf('legacy-deleted')).imDefaultRoute).not.toBeNull();
  });

  it('fails instead of reporting done when the provider catalog is unavailable', async () => {
    await insertTask('legacy-default', OLD, { record: null });
    mocks.listProviders.mockResolvedValueOnce(null);

    await expect(backfillLegacyImDefaultRoutes('feishu', CONFIG)).rejects.toThrow(/provider catalog unavailable/);
    expect((await rowOf('legacy-default')).imDefaultRoute).toBeNull();
  });

  it('does not need the catalog when no legacy task is left', async () => {
    await insertTask('recorded', OLD);
    mocks.listProviders.mockResolvedValueOnce(null);

    await expect(backfillLegacyImDefaultRoutes('feishu', CONFIG)).resolves.toBe(0);
  });
});

describe('backfillLegacyImDefaultRoutesAtStartup', () => {
  it('claims legacy rows for every configured channel at startup', async () => {
    mocks.fingerprint.mockReturnValue('fp-old');
    await insertTask('legacy-feishu', OLD, { record: null });
    await insertTask('legacy-telegram', OLD, { record: null, source: 'telegram' });

    await expect(
      backfillLegacyImDefaultRoutesAtStartup([
        { source: 'feishu', config: CONFIG },
        { source: 'telegram', config: CONFIG },
      ]),
    ).resolves.toBeUndefined();

    expect(parseImDefaultRouteRecord((await rowOf('legacy-feishu')).imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-old',
      route: OLD,
    });
    expect(parseImDefaultRouteRecord((await rowOf('legacy-telegram')).imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-old',
      route: OLD,
    });
  });

  it('keeps sweeping the remaining channels when one startup backfill fails', async () => {
    mocks.fingerprint.mockReturnValue('fp-old');
    await insertTask('legacy-feishu', OLD, { record: null });
    await insertTask('legacy-telegram', OLD, { record: null, source: 'telegram' });
    mocks.listProviders.mockResolvedValueOnce(null);

    await expect(
      backfillLegacyImDefaultRoutesAtStartup([
        { source: 'feishu', config: CONFIG },
        { source: 'telegram', config: CONFIG },
      ]),
    ).resolves.toBeUndefined();

    expect((await rowOf('legacy-feishu')).imDefaultRoute).toBeNull();
    expect(parseImDefaultRouteRecord((await rowOf('legacy-telegram')).imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-old',
      route: OLD,
    });
  });
});

describe('markImSessionManualRouteOverride', () => {
  it('marks a channel-owned task so it stops following for good', async () => {
    await insertTask('t1', OLD);
    await markImSessionManualRouteOverride('t1');

    expect(parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute)).toEqual({
      v: 1,
      fp: '',
      route: OLD,
      manual: true,
    });
  });

  it('reads and writes through the client captured at entry (owner boundary)', async () => {
    await insertTask('t1', OLD);
    const realDb = db;
    const write = markImSessionManualRouteOverride('t1');
    db = {
      select: () => { throw new Error('owner switched'); },
      update: () => { throw new Error('owner switched'); },
    } as never;
    await write;
    db = realDb;

    expect(parseImDefaultRouteRecord((await rowOf('t1')).imDefaultRoute)?.manual).toBe(true);
  });

  it('refuses to write the marker when the owner scope changed mid-flight', async () => {
    await insertTask('t1', OLD);
    mocks.ownerScopeKey.mockReturnValueOnce('owner-1').mockReturnValueOnce('owner-2');

    await expect(markImSessionManualRouteOverride('t1')).rejects.toThrow(/retry the selection/);
    expect((await rowOf('t1')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });

  it('refuses to write the marker while an account boundary is in flight', async () => {
    await insertTask('t1', OLD);
    mocks.boundaryPending.mockReturnValueOnce(true);

    await expect(markImSessionManualRouteOverride('t1')).rejects.toThrow(/retry the selection/);
    expect((await rowOf('t1')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });

  it('does not touch tasks outside the channel follow surface', async () => {
    await insertTask('desktop', OLD, { source: 'desktop', record: null });
    await insertTask('remote', OLD, { remoteHostId: 'ssh-1' });
    await markImSessionManualRouteOverride('desktop');
    await markImSessionManualRouteOverride('remote');

    expect((await rowOf('desktop')).imDefaultRoute).toBeNull();
    expect((await rowOf('remote')).imDefaultRoute).toBe(buildImDefaultRouteRecord('fp-old', OLD));
  });

  it('preserves workspaceOrigin across default route sync, manual route override, and followImDefaultsForTasks', async () => {
    const { followImDefaultsForTasks } = await import('../existingTasksCore');

    await insertTask('manual-sync', OLD, {
      record: buildImDefaultRouteRecord('fp-old', OLD, undefined, { workspaceOrigin: 'manual' }),
    });
    const follower = sync();
    await follower.syncUnderLock('manual-sync');
    expect(parseImDefaultRouteRecord((await rowOf('manual-sync')).imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-new',
      route: NEW,
      workspaceOrigin: 'manual',
    });

    await markImSessionManualRouteOverride('manual-sync');
    expect(parseImDefaultRouteRecord((await rowOf('manual-sync')).imDefaultRoute)).toEqual({
      v: 1,
      fp: '',
      route: NEW,
      manual: true,
      workspaceOrigin: 'manual',
    });

    await followImDefaultsForTasks(['manual-sync'], () => {});
    expect(parseImDefaultRouteRecord((await rowOf('manual-sync')).imDefaultRoute)).toMatchObject({
      v: 1,
      route: NEW,
      workspaceOrigin: 'manual',
    });

    await insertTask('legacy-manual-only', OLD, {
      record: '{"workspaceOrigin":"manual"}',
    });
    await markImSessionManualRouteOverride('legacy-manual-only');
    expect(parseImDefaultRouteRecord((await rowOf('legacy-manual-only')).imDefaultRoute)).toEqual({
      v: 1,
      fp: '',
      route: OLD,
      manual: true,
      workspaceOrigin: 'manual',
    });

    await insertTask('settings-sync', OLD, {
      record: buildImDefaultRouteRecord('fp-old', OLD, undefined, { workspaceOrigin: 'settings' }),
    });
    await follower.syncUnderLock('settings-sync');
    expect(parseImDefaultRouteRecord((await rowOf('settings-sync')).imDefaultRoute)?.workspaceOrigin).toBe('settings');
  });
});

describe('resetImSessionToChannelDefaults', () => {
  it('writes the new route with its record and drops a stale pending switch', async () => {
    await insertTask('t1', { ...OLD, model: 'claude-sonnet-5' });
    mocks.readPendingRoute.mockReturnValue(NEW);
    await resetImSessionToChannelDefaults(
      't1',
      CONFIG,
      {
        id: 't1',
        agentKind: 'codex',
        workingDir: '/tmp/im',
        model: 'gpt-5.5',
        effort: 'high',
        permissionMode: 'auto',
        fastMode: false,
        sdkSessionId: null,
        providerId: 'openai',
        defaultRouteFingerprint: 'fp-new',
      },
      'feishu',
    );

    const row = await rowOf('t1');
    expect(row.model).toBe('gpt-5.5');
    expect(parseImDefaultRouteRecord(row.imDefaultRoute)).toEqual({ v: 1, fp: 'fp-new', route: NEW });
    expect(mocks.cancelPending).toHaveBeenCalledWith('t1');
  });
});

describe('createSession', () => {
  it('records the channel default it created the task from, and keeps a revived row as is', async () => {
    const { createImSessionRepo } = await import('../sessionRepo');
    mocks.resolveDefaults.mockResolvedValue({ ...NEW, permissionMode: 'auto', fastMode: false, fingerprint: 'fp-new' });
    const ns = {
      source: 'feishu',
      sessionIdFor: (bot: string, user: string) => `feishu_${bot}_${user}`,
      defaultTitle: () => 'Feishu',
      ensureWorkingDir: () => '/tmp/im',
      extraInsertColumns: (bot: string, user: string) => ({ feishuBotAppId: bot, feishuOpenId: user }),
    } as unknown as Parameters<typeof createImSessionRepo>[1];
    const repo = createImSessionRepo(CONFIG, ns);

    const created = await repo.createSession('cli_bot', 'ou_user');
    expect(parseImDefaultRouteRecord((await rowOf(created.id)).imDefaultRoute)).toEqual({
      v: 1,
      fp: 'fp-new',
      route: NEW,
    });

    await db.update(sessions).set({ status: 'archived', imDefaultRoute: 'kept' }).where(eq(sessions.id, created.id));
    await repo.createSession('cli_bot', 'ou_user');
    expect((await rowOf(created.id)).imDefaultRoute).toBe('kept');
  });
});


describe('official bot follows defaults without an extra control', () => {
  const hookFp = JSON.stringify(['hook', 'telegram', 'old-default']);
  const nextHookFp = JSON.stringify(['hook', 'telegram', 'new-default']);
  beforeEach(() => {
    mocks.fingerprint.mockReturnValue(nextHookFp);
    mocks.resolveDefaults.mockResolvedValue({ ...NEW, fingerprint: nextHookFp });
  });
  const hookRecord = buildImDefaultRouteRecord(hookFp, OLD);
  async function officialFollower() {
    const { isHookDefaultRouteRow } = await import('../../../hook-control/defaultRouteFollow');
    return createDefaultRouteFollower({
      label: 'hook', ownsRow: isHookDefaultRouteRow,
      fingerprint: mocks.fingerprint, resolveTarget: mocks.resolveDefaults,
      isRouteUsable: async () => true,
    });
  }

  it('records a new official task and follows on its next message, preserving Fast and permissions', async () => {
    const { writeHookDefaultRouteRecord } = await import('../../../hook-control/defaultRouteFollow');
    await insertTask('official', OLD, { source: 'telegram', marker: false, record: null, fastMode: true });
    await writeHookDefaultRouteRecord('official', hookFp);
    await (await officialFollower()).syncUnderLock('official');
    expect(mocks.applyRoute).toHaveBeenCalledWith('official', { ...NEW, agentDeviceId: null, fastMode: true }, 'claude-code', null);
    expect((await rowOf('official')).permissionMode).toBe('auto');
    expect(parseImDefaultRouteRecord((await rowOf('official')).imDefaultRoute)?.fp).toBe(nextHookFp);
    mocks.fingerprint.mockReturnValue(hookFp);
    mocks.resolveDefaults.mockResolvedValue({ ...OLD, fingerprint: hookFp });
    await (await officialFollower()).syncUnderLock('official');
    expect((await rowOf('official')).model).toBe(OLD.model);
  });

  it('follows a task created by automatic model selection once a default is chosen', async () => {
    const { writeHookDefaultRouteRecord } = await import('../../../hook-control/defaultRouteFollow');
    const { resolvedImDefaultFingerprint } = await import('../../../../shared/imAutomaticModel');
    const automaticFp = resolvedImDefaultFingerprint(hookFp, {
      agentKind: OLD.agentKind,
      agents: { [OLD.agentKind]: { model: OLD.model, providerId: OLD.providerId, effort: OLD.effort } },
    } as unknown as Parameters<typeof resolvedImDefaultFingerprint>[1]);
    await insertTask('official', OLD, { source: 'telegram', marker: false, record: null });
    await writeHookDefaultRouteRecord('official', automaticFp);
    await (await officialFollower()).syncUnderLock('official');
    expect(mocks.applyRoute).toHaveBeenCalledWith('official', { ...NEW, agentDeviceId: null, fastMode: false }, 'claude-code', null);
    expect(parseImDefaultRouteRecord((await rowOf('official')).imDefaultRoute)?.fp).toBe(nextHookFp);
  });

  it('a same-value manual selection permanently stops following; a new task follows again', async () => {
    const { writeHookDefaultRouteRecord } = await import('../../../hook-control/defaultRouteFollow');
    await insertTask('official', OLD, { source: 'telegram', marker: false, record: hookRecord });
    await markImSessionManualRouteOverride('official');
    await writeHookDefaultRouteRecord('official', hookFp);
    await (await officialFollower()).syncUnderLock('official');
    expect(mocks.applyRoute).not.toHaveBeenCalled();
    expect(parseImDefaultRouteRecord((await rowOf('official')).imDefaultRoute)?.manual).toBe(true);
    await insertTask('new-task', OLD, { source: 'telegram', marker: false, record: null });
    await writeHookDefaultRouteRecord('new-task', hookFp);
    await (await officialFollower()).syncUnderLock('new-task');
    expect(mocks.applyRoute).toHaveBeenCalledTimes(1);
    expect((await rowOf('official')).model).toBe(OLD.model);
  });

  it('records the actual remote device and follows device changes without treating them as manual choices', async () => {
    const { writeHookDefaultRouteRecord } = await import('../../../hook-control/defaultRouteFollow');
    const remote = { ...OLD, agentDeviceId: 'share:owner' };
    await insertTask('official', remote, { source: 'telegram', marker: false, record: null });
    await writeHookDefaultRouteRecord('official', hookFp);
    expect(parseImDefaultRouteRecord((await rowOf('official')).imDefaultRoute)?.route).toMatchObject(remote);
    mocks.resolveDefaults.mockResolvedValue({ ...remote, agentDeviceId: 'share:other', fingerprint: nextHookFp });
    await (await officialFollower()).syncUnderLock('official');
    expect(mocks.applyRoute).toHaveBeenCalledWith('official', { ...remote, agentDeviceId: 'share:other', fastMode: false }, 'claude-code', null);
    expect((await rowOf('official')).agentDeviceId).toBe('share:other');
  });

  it('follows channel default to and from a plugin engine and respects manual acp override', async () => {
    const { writeHookDefaultRouteRecord } = await import('../../../hook-control/defaultRouteFollow');
    const ACP_ROUTE: ImDefaultRoute = {
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:_ns__local__agy-acp:agy',
      effort: 'high',
      agentDeviceId: 'mini',
    };
    await insertTask('official-acp', OLD, { source: 'x', marker: false, record: null });
    await writeHookDefaultRouteRecord('official-acp', hookFp);
    mocks.resolveDefaults.mockResolvedValue({ ...ACP_ROUTE, fingerprint: nextHookFp });
    await (await officialFollower()).syncUnderLock('official-acp');
    expect(mocks.applyRoute).toHaveBeenCalledWith(
      'official-acp',
      { ...ACP_ROUTE, fastMode: false },
      'claude-code',
      null,
    );
    expect((await rowOf('official-acp')).agentKind).toBe('acp');
    expect((await rowOf('official-acp')).providerId).toBe(ACP_ROUTE.providerId);

    await db.update(sessions).set({ fastMode: true }).where(eq(sessions.id, 'official-acp'));
    mocks.fingerprint.mockReturnValue('["hook","fp-back-cc"]');
    mocks.resolveDefaults.mockResolvedValue({ ...NEW, fingerprint: '["hook","fp-back-cc"]' });
    await (await officialFollower()).syncUnderLock('official-acp');
    expect(mocks.applyRoute).toHaveBeenLastCalledWith(
      'official-acp',
      { ...NEW, agentDeviceId: null, fastMode: false },
      'acp',
      ACP_ROUTE.providerId,
    );
  });

  it('does not claim historical official tasks, personal bot tasks, or remote tasks', async () => {
    await insertTask('historical', OLD, { source: 'telegram', marker: false, record: null });
    await insertTask('personal', OLD, { source: 'telegram' });
    await insertTask('remote', OLD, { source: 'telegram', marker: false, remoteHostId: 'other' });
    await insertTask('rotated-personal', OLD, { source: 'telegram', marker: false });
    const follower = await officialFollower();
    for (const id of ['historical', 'personal', 'remote', 'rotated-personal']) await follower.syncUnderLock(id);
    expect(mocks.applyRoute).not.toHaveBeenCalled();
    expect(mocks.resolveDefaults).not.toHaveBeenCalled();
  });

  it('defers a busy follow switch so generic pending application cannot interrupt it', async () => {
    await insertTask('official', OLD, { source: 'telegram', marker: false, record: hookRecord });
    mocks.applyRoute.mockResolvedValue('staged');
    mocks.readPendingRoute.mockReturnValue({ ...NEW, rev: 7 });
    mocks.readPendingRoute.mockReturnValueOnce(undefined);
    expect(await (await officialFollower()).syncUnderLock('official')).toBe(true);
    expect(parseImDefaultRouteRecord((await rowOf('official')).imDefaultRoute)?.pendingRev).toBe(7);
  });

  it('passes current providerId when following away from a plugin engine session', async () => {
    const oldAcp = {
      agentKind: 'acp' as const,
      model: 'deepseek-v4',
      providerId: 'acp-plugin:dsh:dsh',
      effort: '',
    };
    const nextAcp = {
      agentKind: 'acp' as const,
      model: 'gemini-3-pro',
      providerId: 'acp-plugin:agy:agy',
      effort: '',
    };
    await insertTask('official-acp', oldAcp, {
      source: 'telegram',
      marker: false,
      record: buildImDefaultRouteRecord(hookFp, oldAcp),
    });
    mocks.resolveDefaults.mockResolvedValue({ ...nextAcp, fingerprint: nextHookFp });
    await (await officialFollower()).syncUnderLock('official-acp');
    expect(mocks.applyRoute).toHaveBeenCalledWith(
      'official-acp',
      { ...nextAcp, agentDeviceId: null, fastMode: false },
      'acp',
      oldAcp.providerId,
    );
  });
});

describe('默认换了但模型相同时，任务的智能路由也要换过去', () => {
  const attach = vi.fn();
  beforeEach(() => {
    attach.mockReset();
    registerModelGroupStartBridge({ attach } as unknown as Parameters<typeof registerModelGroupStartBridge>[0]);
  });
  afterEach(() => registerModelGroupStartBridge(null));

  it.each([true, false])('同型号 Codex 切换订阅时仅为模型组保留绑定 (模型组=%s)', async (group) => {
    const target = { ...NEW, providerId: 'openai-sub-12345678' };
    mocks.resolveDefaults.mockResolvedValue({
      ...target, fingerprint: 'fp-new', ...(group ? { modelGroupStart: 'route-new' } : {}),
    });
    await insertTask('t1', NEW, { record: buildImDefaultRouteRecord('fp-old', NEW) });
    await sync().syncUnderLock('t1');

    expect(mocks.applyRoute).toHaveBeenCalledWith(
      't1',
      { ...target, agentDeviceId: null, fastMode: false, ...(group ? { preserveModelGroupBinding: true } : {}) },
      'codex',
      NEW.providerId,
    );
    expect(attach.mock.calls).toEqual(group ? [['t1', 'route-new']] : []);
  });

  it('新默认是另一个智能路由：绑到新的', async () => {
    mocks.resolveDefaults.mockResolvedValue({ ...OLD, fingerprint: 'fp-new', modelGroupStart: 'route-new' });
    await insertTask('t1', OLD);
    await sync().syncUnderLock('t1');
    expect(attach.mock.calls).toEqual([['t1', 'route-new']]);
  });

  it('新默认是固定模型：解开旧的智能路由', async () => {
    mocks.resolveDefaults.mockResolvedValue({ ...OLD, fingerprint: 'fp-new' });
    mocks.modelGroupBinding.mockResolvedValue({ selection: { type: 'route', id: 'route-old' }, pickedKey: 'claude-code\0xd\0claude-opus-4-8\0' });
    await insertTask('t1', OLD);
    await sync().syncUnderLock('t1');
    expect(attach).not.toHaveBeenCalled();
    expect(mocks.unbindModelGroup.mock.calls).toEqual([['t1']]);
  });
});

describe('已有 IM 任务一起换成默认模型', () => {
  const manual = buildImManualRouteOverrideRecord(OLD);
  const hookRecord = buildImDefaultRouteRecord('["hook","telegram"]', OLD);
  const follows = async () =>
    Object.fromEntries((await listImExistingTasks()).tasks.map((task) => [task.sessionId, task.followsDefault]));

  beforeEach(() => {
    setImProjectPorts({
      projectWorkspaces: () => ({ cindy: '/proj/cindy', chat: '/tmp/im' }),
    } as unknown as Parameters<typeof setImProjectPorts>[0]);
  });
  afterEach(() => setImProjectPorts(null));

  it('只列出机器人自己的任务，并分清属于哪个机器人或项目、是否跟随默认', async () => {
    await insertTask('following', OLD);
    await insertTask('picked', OLD, { record: manual });
    await insertTask('before-following-existed', OLD, { record: null });
    await insertTask('official-project', OLD, { source: 'telegram', marker: false, record: hookRecord });
    await db.update(sessions).set({ workingDir: '/proj/cindy/.cindy-worktrees/calm-river' }).where(eq(sessions.id, 'official-project'));
    await insertTask('official-chat', OLD, { source: 'discord-hook', marker: false, record: manual });
    await db.update(sessions).set({ workspaceKind: 'dialogue' }).where(eq(sessions.id, 'official-chat'));
    await insertTask('archived', OLD, { status: 'archived', record: manual });
    await insertTask('remote', OLD, { remoteHostId: 'other', record: manual });
    await insertTask('desktop-task', OLD, { source: 'desktop', marker: false, record: manual });
    await insertTask('teammate', OLD, { record: manual });
    await db.insert(botSessionLinks).values({ id: 'link', botId: 'bot-1', sessionId: 'teammate', role: 'channel', createdAt: 1 });

    const { tasks } = await listImExistingTasks();

    expect(Object.fromEntries(tasks.map(({ sessionId, title: _title, ...task }) => [sessionId, task]))).toEqual({
      following: { channel: 'feishu', personal: true, workspace: null, followsDefault: true },
      picked: { channel: 'feishu', personal: true, workspace: null, followsDefault: false },
      'before-following-existed': { channel: 'feishu', personal: true, workspace: null, followsDefault: false },
      'official-project': { channel: 'telegram', personal: false, workspace: 'cindy', followsDefault: true },
      'official-chat': { channel: 'discord', personal: false, workspace: 'chat', followsDefault: false },
    });
  });

  it('列出哪些群聊和私聊单独选了项目，移除项目前用来说明影响', async () => {
    const { registerImChatSource, unregisterImChatSource } = await import('../chatSources');
    const source = { botId: () => 'bot', connected: () => true };
    registerImChatSource('telegram', source);
    mocks.chatSettingsList.mockReturnValue([
      { chatId: '-1', settings: { projectDir: '/proj/cindy', name: '产品群' } },
      { chatId: '@dm', settings: { projectDir: '/proj/cindy', name: null } },
      { chatId: '-2', settings: { projectDir: '/proj/other', name: '别的群' } },
      { chatId: '-3', settings: { projectDir: null, name: '没选项目' } },
    ]);
    try {
      expect((await listImExistingTasks()).projectUses).toEqual([
        { workspace: 'cindy', channel: 'telegram', scope: 'chat', name: '产品群' },
        { workspace: 'cindy', channel: 'telegram', scope: 'dm', name: null },
      ]);
    } finally {
      mocks.chatSettingsList.mockReturnValue([]);
      unregisterImChatSource('telegram', source);
    }
  });

  it('单独设过模型的群不算在内，也不会被一起换掉', async () => {
    await insertTask('own-group', OLD, { record: manual });
    mocks.chatSettings.mockReturnValue({ route: { ...OLD, effort: 'high' } });

    expect((await listImExistingTasks()).tasks).toEqual([]);
    expect(await followImDefaultsForTasks(['own-group'], () => {})).toEqual({ tasks: [], changed: 0 });
    expect((await rowOf('own-group')).imDefaultRoute).toBe(manual);
  });

  it('一起换之后，下一条消息就用新的默认模型，暂存的旧选择不再生效', async () => {
    const choice = JSON.stringify({ schema: 1, revision: 'r1', kind: 'route', selection: { type: 'route', id: 'user-route' }, options: {} });
    await insertTask('t1', OLD, { record: manual });
    await db.update(sessions).set({ pendingModelChoice: choice }).where(eq(sessions.id, 't1'));
    await insertTask('untouched', OLD, { record: manual });

    expect((await followImDefaultsForTasks(['t1', 'missing'], () => {})).changed).toBe(1);
    expect(await follows()).toEqual({ t1: true, untouched: false });
    expect(mocks.cancelPending).toHaveBeenCalledWith('t1');
    expect((await rowOf('t1')).model).toBe(OLD.model);
    await sync().syncUnderLock('t1');
    await sync().syncUnderLock('untouched');

    expect(await rowOf('t1')).toMatchObject({ model: NEW.model, pendingModelChoice: null });
    expect((await rowOf('untouched')).model).toBe(OLD.model);
  });

  it('官方机器人的任务也能重新跟随', async () => {
    const { isHookDefaultRouteRow } = await import('../../../hook-control/defaultRouteFollow');
    await insertTask('official', OLD, { source: 'telegram', marker: false, record: manual });
    await followImDefaultsForTasks(['official'], () => {});
    await createDefaultRouteFollower({
      label: 'hook', ownsRow: isHookDefaultRouteRow, fingerprint: mocks.fingerprint,
      resolveTarget: mocks.resolveDefaults, isRouteUsable: async () => true,
    }).syncUnderLock('official');

    expect((await rowOf('official')).model).toBe(NEW.model);
  });

  it('官方 Slack 的任务落库为桌面来源加 im_channel，也能列出并重新跟随', async () => {
    const { isHookDefaultRouteRow } = await import('../../../hook-control/defaultRouteFollow');
    await insertTask('slack', OLD, { source: 'desktop', marker: false, record: manual });
    await db.update(sessions).set({ imChannel: 'slack', workingDir: '/proj/cindy' }).where(eq(sessions.id, 'slack'));

    expect((await listImExistingTasks()).tasks.map(({ sessionId, title: _title, ...task }) => [sessionId, task]))
      .toEqual([['slack', { channel: 'slack', personal: false, workspace: 'cindy', followsDefault: false }]]);

    expect((await followImDefaultsForTasks(['slack'], () => {})).changed).toBe(1);
    await createDefaultRouteFollower({
      label: 'hook', ownsRow: isHookDefaultRouteRow, fingerprint: mocks.fingerprint,
      resolveTarget: mocks.resolveDefaults, isRouteUsable: async () => true,
    }).syncUnderLock('slack');

    expect((await rowOf('slack')).model).toBe(NEW.model);
  });

  it('单独调过推理强度的任务，一起换时不再保留旧的强度', async () => {
    mocks.modelGroupBinding.mockResolvedValue({ selection: { type: 'route', id: 'route-1' }, pickedKey: null, taskEffort: true });
    await insertTask('t1', OLD, { record: manual });
    await followImDefaultsForTasks(['t1'], () => {});
    expect(mocks.unbindModelGroup.mock.calls).toEqual([['t1']]);
  });

  it('账号切换中不写入任何任务', async () => {
    await insertTask('t1', OLD, { record: manual });
    await expect(followImDefaultsForTasks(['t1'], () => { throw new Error('owner changed'); })).rejects.toThrow('owner changed');
    expect((await rowOf('t1')).imDefaultRoute).toBe(manual);
  });
});

it('awaits an asynchronous drizzle proxy run() and propagates its rejection', async () => {
  const task = {
    id: 'telegram-async', source: 'telegram', status: 'active', remoteHostId: null, orcaRole: null,
    agentKind: 'cc', model: OLD.model, providerId: OLD.providerId, agentDeviceId: null,
    effort: OLD.effort, imDefaultRoute: null, feishuBotAppId: null, imBotContextId: 'bot',
  };
  let wrote = false;
  let rejectRun: (err: Error) => void = () => {};
  let started: () => void = () => {};
  const runStarted = new Promise<void>(resolve => { started = resolve; });
  const runGate = new Promise<void>((_resolve, reject) => { rejectRun = reject; });
  const dbClient = {
    drizzle: {
      select: () => ({ from: () => ({ where: () => Promise.resolve([task]) }) }),
      update: () => ({
        set: () => ({
          where: () => ({
            run: () => {
              wrote = true;
              started();
              return runGate;
            },
          }),
        }),
      }),
    },
  } as never;

  const pending = backfillLegacyImDefaultRoutes('telegram', CONFIG, dbClient);
  const assertion = expect(pending).rejects.toThrow('proxy update failed');
  await runStarted;
  rejectRun(new Error('proxy update failed'));
  await assertion;
  expect(wrote).toBe(true);
});

it('a worker UPDATE that is still queued when the guard is revoked never reaches SQLite', async () => {
  const raw = new Database(':memory:');
  raw.exec(createTableSql());
  const localDb = drizzle(raw);
  await localDb.insert(sessions).values({
    id: 'telegram-queued', title: 'telegram-queued', status: 'active', agentKind: 'cc',
    model: OLD.model, providerId: OLD.providerId, agentDeviceId: null, effort: OLD.effort,
    fastMode: false, permissionMode: 'auto', workingDir: '/tmp/im', source: 'telegram',
    imBotContextId: 'bot', imUserId: 'user', imDefaultRoute: null, createdAt: 1, updatedAt: 1,
  } as typeof sessions.$inferInsert);

  type Send = <R = unknown>(op: string, args?: unknown, transferList?: unknown[], preSend?: () => void) => Promise<R>;
  const queued: Array<() => void> = [];
  const send = ((op: string, args: any, _transfer?: unknown, preSend?: () => void) => {
    const { sql, params = [] } = args as { sql: string; params?: unknown[] };
    if (op === 'run' && /^\s*update/i.test(sql)) {
      return new Promise<unknown>((resolve, reject) => {
        queued.push(() => {
          try {
            preSend?.();
          } catch (err) {
            reject(err);
            return;
          }
          try {
            resolve(raw.prepare(sql).run(...params));
          } catch (err) {
            reject(err);
          }
        });
      });
    }
    const statement = raw.prepare(sql);
    if (op === 'rawAll') return Promise.resolve(statement.raw().all(...params));
    if (op === 'rawGet') return Promise.resolve(statement.raw().get(...params));
    return Promise.resolve(statement.run(...params));
  }) as Send;
  const client = {
    drizzle: createDrizzleProxy({ send }),
    drizzleWithPreSend: (preSend: () => void) =>
      createDrizzleProxy({ send: <R = unknown>(op: string, args?: unknown, transferList?: unknown[]) =>
        send<R>(op, args, transferList, preSend) }),
  } as never;

  let revoked = false;
  const pending = backfillLegacyImDefaultRoutes('telegram', CONFIG, client, {
    assertWrite: () => { if (revoked) throw new Error('profile handed to the desktop'); },
  });
  for (let i = 0; i < 2_000 && queued.length === 0; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(queued).toHaveLength(1);
  revoked = true;
  queued[0]();
  await expect(pending).rejects.toThrow('profile handed to the desktop');
  const [row] = await localDb.select().from(sessions).where(eq(sessions.id, 'telegram-queued'));
  expect(row!.imDefaultRoute).toBeNull();
  raw.close();
});
