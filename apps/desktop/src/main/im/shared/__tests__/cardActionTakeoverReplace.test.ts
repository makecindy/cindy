import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelIM, IMCardActionEvent } from '@cindy/im';
import type { DesktopCcPrefs } from '../../index';

const mocks = vi.hoisted(() => ({
  isControlProjectRemoved: vi.fn(async (_directory: string) => false),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  bindingGet: vi.fn(),
  bindingAttach: vi.fn(),
  bindingAttachWithResult: vi.fn(),
  executeDetach: vi.fn(),
  generateTakeoverSummary: vi.fn(),
  getMaker: vi.fn(),
  closeSession: vi.fn(async () => {}),
  getDesktopCcPrefs: vi.fn<(register?: (check: () => void) => void) => DesktopCcPrefs | null | Promise<DesktopCcPrefs>>(() => null),
  resolveLenientSessionRoute: vi.fn(),
  resolveNewTaskDefaultModelRoute: vi.fn(async () => ({ model: 'claude-sonnet-4-6', providerId: null })),
  applyRuntimeSetModelChange:
    vi.fn<(input: unknown) => Promise<{ status: 'applied' | 'deferred' }>>(),
  applyPiImModelSelectionUnderLock: vi.fn(async (): Promise<{
    status: 'applied' | 'deferred'; generation?: number; effectiveProviderId?: string | null;
    effectiveModelId?: string;
  }> => ({ status: 'applied' })),
  cancelPendingSessionRuntimeMutation: vi.fn(() => true),
  actualApplyRuntimeSetModelChange: null as null | ((input: never) => Promise<unknown>),
  registerPendingCredentialSwitchForSession: vi.fn(),
  clearPendingCredentialSwitchForSession: vi.fn(),
  wakeSessionInputAfterCredentialSwitch: vi.fn(),
  getPendingCredentialSwitchTarget: vi.fn(() => undefined),
  readModelRouteSnapshot: vi.fn(
    async (): Promise<{ model: string; effort: string; providerId: string | null; fastMode?: boolean } | null> => null,
  ),
  readPermissionMode: vi.fn(async () => 'auto'),
  updatePermissionMode: vi.fn(async () => {}),
  updateModelEffort: vi.fn(async () => {}),
  markManualOverride: vi.fn(async () => {}),
  getSessionProvider: vi.fn<() => string | null>(() => null),
  setSessionProvider: vi.fn(),
  isSessionInTurn: vi.fn(() => false),
  cancelPendingAgentSwitchForSession: vi.fn(),
  listPluginEngineViews: vi.fn<() => Array<Record<string, unknown>>>(() => []),
  listPluginEngineViewsForAdmission: vi.fn<(providerId?: string | null) => Promise<Array<Record<string, unknown>>>>(async () => []),
  pluginEngineSettingsOf: vi.fn<(provider: { key: string }) => { disabledModels?: readonly string[] }>(() => ({})),
  withSendToSessionLock: vi.fn(async (_sessionId: string, task: () => Promise<unknown>) => task()),
  userDataDir: process.env.TMPDIR ?? process.env.TEMP ?? '/tmp',
}));

vi.mock('electron', () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: () => mocks.userDataDir,
    isPackaged: false,
  },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../logger', () => ({ createLogger: () => mocks.logger }));
vi.mock('../../../maker-host', () => ({ getMaker: mocks.getMaker }));
vi.mock('../../../maker-host/model-route-guard-live', () => ({
  resolveLenientSessionRoute: mocks.resolveLenientSessionRoute,
  resolveNewTaskDefaultModelRoute: mocks.resolveNewTaskDefaultModelRoute,
}));
vi.mock('../../index', () => ({ getDesktopCcPrefs: mocks.getDesktopCcPrefs }));
vi.mock('../controlProjects', () => ({
  isControlProjectRemoved: mocks.isControlProjectRemoved,
  listProjectsForControl: vi.fn(async () => []),
  listSessionsForWorkspace: vi.fn(async () => []),
  readSessionTitle: vi.fn(async () => null),
}));
vi.mock('../../binding', () => ({
  bindingStore: {
    get: mocks.bindingGet,
    attach: mocks.bindingAttach,
    attachWithResult: mocks.bindingAttachWithResult,
  },
  executeDetach: mocks.executeDetach,
}));
vi.mock('../sessionSummary', () => ({
  generateTakeoverSummary: mocks.generateTakeoverSummary,
}));
vi.mock('../fbotTitle', () => ({
  FBOT_DRAFT_TITLE: 'FBot · New',
}));
vi.mock('../sessionRepo', () => ({
  readModelRouteSnapshot: mocks.readModelRouteSnapshot,
  readPermissionMode: mocks.readPermissionMode,
  touchUserSent: vi.fn(async () => {}),
  updateModelEffort: mocks.updateModelEffort,
  updatePermissionMode: mocks.updatePermissionMode,
}));
vi.mock('../manualRouteOverride', () => ({
  markImSessionManualRouteOverride: mocks.markManualOverride,
}));
vi.mock('../../../maker-host/session-provider-store', () => ({
  getSessionProvider: mocks.getSessionProvider,
  normalizeSessionProviderId: (providerId: string | null | undefined) =>
    providerId === undefined ? undefined : providerId?.trim() || null,
  setSessionProvider: mocks.setSessionProvider,
}));
vi.mock('../../../maker-ipc/runtimeSetModel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../maker-ipc/runtimeSetModel')>();
  mocks.actualApplyRuntimeSetModelChange = actual.applyRuntimeSetModelChange as never;
  return { applyRuntimeSetModelChange: mocks.applyRuntimeSetModelChange };
});
vi.mock('../../../maker-ipc/register', () => ({
  applyPiImModelSelectionUnderLock: mocks.applyPiImModelSelectionUnderLock,
  cancelPendingAgentSwitchForSession: mocks.cancelPendingAgentSwitchForSession,
  isSessionInTurn: mocks.isSessionInTurn,
  registerPendingCredentialSwitchForSession: mocks.registerPendingCredentialSwitchForSession,
  clearPendingCredentialSwitchForSession: mocks.clearPendingCredentialSwitchForSession,
  wakeSessionInputAfterCredentialSwitch: mocks.wakeSessionInputAfterCredentialSwitch,
  getPendingCredentialSwitchTarget: mocks.getPendingCredentialSwitchTarget,
  withSendToSessionLock: mocks.withSendToSessionLock,
}));
vi.mock('../../../maker-ipc/sendToSessionLock', async original => ({
  ...(await original<typeof import('../../../maker-ipc/sendToSessionLock')>()),
  withSendToSessionLock: mocks.withSendToSessionLock,
}));
vi.mock('../../../maker-ipc/sessionRuntimeControl', () => ({
  cancelPendingSessionRuntimeMutation: mocks.cancelPendingSessionRuntimeMutation,
}));
vi.mock('../../../maker-ipc/pluginEnginesIpc', () => ({
  listPluginEngineViews: mocks.listPluginEngineViews,
  listPluginEngineViewsForAdmission: mocks.listPluginEngineViewsForAdmission,
  pluginEngineSettingsOf: mocks.pluginEngineSettingsOf,
}));
vi.mock('../pendingInteractions', () => ({
  resolvePending: vi.fn(() => false),
  lookupPending: vi.fn(() => null),
}));

import { ui as slackUi } from './threadUiFixture';
import { readSessionTitle } from '../controlProjects';
import * as control from '../../../maker-ipc/register';
import { getMaker } from '../../../maker-host';
import { resolveLenientSessionRoute, resolveNewTaskDefaultModelRoute } from '../../../maker-host/model-route-guard-live';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';

bindImRuntimeFixture({
  maker: getMaker,
  getTaskDefaults: register => mocks.getDesktopCcPrefs(register) ?? undefined,
  listPluginEngineViews: mocks.listPluginEngineViews as never,
  listPluginEngineViewsForAdmission: mocks.listPluginEngineViewsForAdmission as never,
  sessionControl: control,
  resolveLenientSessionRoute: (...args) => resolveLenientSessionRoute(...args),
  resolveNewTaskDefaultModelRoute: (...args) => resolveNewTaskDefaultModelRoute(...args),
  createSession: options => getMaker().createSession(options),
});

import { createCardActionHandler } from '../cardActionHandler';
import { resolvePending } from '../pendingInteractions';
import {
  activateImAccountBoundary,
  captureImAccountGeneration,
  deactivateImAccountBoundary,
  waitForImAccountGenerationIdle,
} from '../../accountBoundary';
import type { ImCardBuilders } from '../cardBuilders';
import type { ImChannelAdapter } from '../types';
import type { ImTurnRunner } from '../turnRunner';
import {
  setCodexAppliedCustomProviderRoutes,
  type CodexCustomProviderRoute,
} from '../../../maker-host/codex-custom-provider-route';

function makeIm() {
  const im = {
    sendText: vi.fn(async () => ({ messageId: 'm-text' })),
    sendMarkdownText: vi.fn(async () => ({ messageId: 'm-md' })),
    sendInteractiveCard: vi.fn(async () => ({ messageId: 'm-card' })),
    updateInteractiveCard: vi.fn(async () => {}),
    patchMarkdownCard: vi.fn(async () => {}),
    threadKeyForMessage: vi.fn((id: string) => id),
    onCardAction: vi.fn(),
  };
  return im as unknown as ChannelIM & typeof im;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const cards = {
  buildResolvedCard: (text: string) => ({ title: 'resolved', body: text, buttons: [] }),
  buildControlPickerCard: vi.fn(() => ({ title: 'picker', body: '', buttons: [] })),
  buildControlSessionPickerCard: vi.fn(),
} as unknown as ImCardBuilders;

const turnRunner = {
  getMakerSessionById: vi.fn(() => null),
  getPermissionModes: vi.fn<ImTurnRunner['getPermissionModes']>(),
  prewireAttachedSession: vi.fn(async () => {}),
} as unknown as ImTurnRunner & {
  prewireAttachedSession: ReturnType<typeof vi.fn>;
  getPermissionModes: ReturnType<typeof vi.fn<ImTurnRunner['getPermissionModes']>>;
};

const adapter = {
  channel: 'slack',
  threadScoped: true,
  ui: slackUi,
  config: { agentKind: 'claude-code', defaultModel: 'm', defaultPermissionMode: 'acceptEdits' },
} as unknown as ImChannelAdapter;

function registeredHandler(
  handler: ((e: IMCardActionEvent) => Promise<void>) | null,
): (e: IMCardActionEvent) => Promise<void> {
  if (!handler) throw new Error('card action handler 未注册');
  return handler;
}

function slackThreadUi(): NonNullable<typeof slackUi.thread> {
  if (!slackUi.thread) throw new Error('slack thread UI 未配置');
  return slackUi.thread;
}

async function pressSessionPick(
  im: ChannelIM,
  overrides?: Partial<IMCardActionEvent>,
  testAdapter: ImChannelAdapter = adapter,
): Promise<void> {
  const attach = createCardActionHandler(testAdapter, cards, turnRunner);
  let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
  (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
    handler = cb;
    return () => {};
  });
  attach(im)();
  await registeredHandler(handler)({
    messageId: 'picker-msg',
    senderId: 'U_NEW',
    buttonId: 'control:session-pick',
    scopeKey: 'anchor-new.ts',
    payload: {
      botAppId: 'BOT1',
      sessionId: 'sess-target',
      sessionTitle: 'My Session',
      displayName: 'proj',
      anchorMessageId: 'anchor-new',
    },
    ...overrides,
  } as IMCardActionEvent);
}

beforeEach(() => {
  setCodexAppliedCustomProviderRoutes([]);
  vi.clearAllMocks();
  activateImAccountBoundary();
  (resolvePending as ReturnType<typeof vi.fn>).mockReturnValue(false);
  mocks.generateTakeoverSummary.mockResolvedValue('brief');
  mocks.bindingAttach.mockResolvedValue(undefined);
  mocks.bindingAttachWithResult.mockResolvedValue({ displaced: null });
  mocks.executeDetach.mockResolvedValue({ wasAttached: true, targetSessionId: 'sess-target' });
  mocks.readModelRouteSnapshot.mockResolvedValue(null);
  mocks.readPermissionMode.mockResolvedValue('auto');
  mocks.updatePermissionMode.mockResolvedValue(undefined);
  mocks.applyRuntimeSetModelChange.mockResolvedValue({ status: 'applied' });
  mocks.applyPiImModelSelectionUnderLock.mockResolvedValue({ status: 'applied' });
  mocks.pluginEngineSettingsOf.mockReturnValue({});
  mocks.getMaker.mockReturnValue({
    createSession: vi.fn(async () => ({ id: 'sess-new' })),
    closeSession: mocks.closeSession,
    getCapabilities: vi.fn(() => ({
      permissionModes: [{ id: 'ask' }, { id: 'auto' }, { id: 'bypassPermissions' }],
    })),
  });
  mocks.getDesktopCcPrefs.mockReturnValue(null);
  mocks.resolveLenientSessionRoute.mockImplementation(
    async (_agent: string, model: string | undefined, providerId: string | null) => ({
      model,
      providerId,
      degraded: false,
    }),
  );
  (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(null);
});

describe('plan_review IM 卡片决策', () => {
  it('Reject 按钮按取消语义 resolve, 不作为修订反馈', async () => {
    const im = makeIm();
    const attach = createCardActionHandler(adapter, cards, turnRunner);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    (resolvePending as ReturnType<typeof vi.fn>).mockReturnValue(true);

    attach(im)();
    await registeredHandler(handler)({
      channelName: 'slack',
      chatId: 'C_PLAN',
      messageId: 'plan-card',
      senderId: 'U_REJECT',
      actorIsOwner: true,
      buttonId: 'plan:reject',
      payload: { requestId: 'plan-request-1' },
    } as IMCardActionEvent);

    expect(resolvePending).toHaveBeenCalledWith('plan-request-1', {
      kind: 'plan_review',
      behavior: 'deny',
      reason: 'user_rejected',
      dismissed: true,
    }, expect.objectContaining({ actorIsOwner: true }));
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'plan-card',
      expect.objectContaining({ body: slackUi.cards.plan.resolvedRejected }),
    );
  });

  it('keeps the complete async card callback inside the closing account scope', async () => {
    const updateGate = deferred();
    const im = makeIm();
    im.updateInteractiveCard.mockImplementationOnce(async () => updateGate.promise);
    const attach = createCardActionHandler(adapter, cards, turnRunner);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    (resolvePending as ReturnType<typeof vi.fn>).mockReturnValue(true);
    attach(im)();
    const accountGeneration = captureImAccountGeneration();
    expect(accountGeneration).not.toBeNull();

    const handling = registeredHandler(handler)({
      channelName: 'slack',
      chatId: 'C_PLAN',
      messageId: 'plan-card',
      senderId: 'U_REJECT',
      buttonId: 'plan:reject',
      payload: { requestId: 'plan-request-drain' },
    } as IMCardActionEvent);
    await vi.waitFor(() => expect(im.updateInteractiveCard).toHaveBeenCalledOnce());
    deactivateImAccountBoundary();

    let drained = false;
    const draining = waitForImAccountGenerationIdle(accountGeneration!).then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    updateGate.resolve();
    await handling;
    await draining;
    expect(drained).toBe(true);
  });
});

describe('control:session-pick 重复接管替换', () => {
  it('按串行 attach 实际替换的 owner 收口旧锚点', async () => {
    const oldIdentity = {
      channel: 'slack',
      botContextId: 'BOT1',
      userId: 'U_OLD',
      scopeKey: 'anchor-old.ts',
    };
    mocks.bindingAttachWithResult.mockResolvedValueOnce({
      displaced: {
        identity: oldIdentity,
        attachedViaCardMessageId: 'anchor-old',
      },
    });

    const im = makeIm();
    await pressSessionPick(im);

    expect(mocks.executeDetach).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'anchor-old',
      expect.objectContaining({
        body: slackThreadUi().takeoverReplaced('My Session'),
      }),
    );
    expect(mocks.bindingAttachWithResult).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'U_NEW', scopeKey: 'anchor-new.ts' }),
      'sess-target',
      expect.anything(),
    );
    const oldAnchorPatchIndex = (
      im.updateInteractiveCard as ReturnType<typeof vi.fn>
    ).mock.calls.findIndex(([messageId]) => messageId === 'anchor-old');
    expect(mocks.bindingAttachWithResult.mock.invocationCallOrder[0]).toBeLessThan(
      (im.updateInteractiveCard as ReturnType<typeof vi.fn>).mock.invocationCallOrder[
        oldAnchorPatchIndex
      ]!,
    );
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'anchor-new',
      expect.objectContaining({
        buttons: [expect.objectContaining({ id: 'control:thread-exit' })],
      }),
    );
  });

  it('新 thread attach 失败 → 旧 binding/listener/锚点保持不变', async () => {
    mocks.bindingAttachWithResult.mockRejectedValueOnce(new Error('db locked'));

    const im = makeIm();
    await pressSessionPick(im);

    expect(mocks.bindingAttachWithResult).toHaveBeenCalled();
    expect(mocks.executeDetach).not.toHaveBeenCalled();
    expect(turnRunner.prewireAttachedSession).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'anchor-new',
      expect.objectContaining({
        body: slackUi.cards.control.attachFailed('db locked'),
      }),
    );
    expect(im.updateInteractiveCard).not.toHaveBeenCalledWith('anchor-old', expect.anything());
  });

  it('跨渠道旧 binding(feishu)→ 原子替换但不 patch 旧卡(本 im 实例 patch 不动)', async () => {
    mocks.bindingAttachWithResult.mockResolvedValueOnce({
      displaced: {
        identity: {
          channel: 'feishu',
          botContextId: 'FBOT',
          userId: 'ou_old',
        },
        attachedViaCardMessageId: 'om_feishu_card',
      },
    });

    const im = makeIm();
    await pressSessionPick(im);

    expect(mocks.executeDetach).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).not.toHaveBeenCalledWith('om_feishu_card', expect.anything());
    expect(mocks.bindingAttachWithResult).toHaveBeenCalled();
  });

  it('Discord 接管普通会话由 attach 原子替换 Feishu，再 prewire Discord', async () => {
    const discordAdapter = {
      ...adapter,
      channel: 'discord',
      threadScoped: false,
    } as ImChannelAdapter;

    const im = makeIm();
    await pressSessionPick(im, undefined, discordAdapter);

    expect(mocks.executeDetach).not.toHaveBeenCalled();
    expect(mocks.bindingAttach).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'discord', userId: 'U_NEW' }),
      'sess-target',
      expect.anything(),
    );
    expect(turnRunner.prewireAttachedSession).toHaveBeenCalledWith('BOT1', 'U_NEW');
    expect(mocks.bindingAttach.mock.invocationCallOrder[0]).toBeLessThan(
      turnRunner.prewireAttachedSession.mock.invocationCallOrder[0]!,
    );
  });

  it('普通渠道新 attach 失败时不显式 detach 旧 binding', async () => {
    mocks.bindingAttach.mockRejectedValueOnce(new Error('db locked'));
    const discordAdapter = {
      ...adapter,
      channel: 'discord',
      threadScoped: false,
    } as ImChannelAdapter;

    const im = makeIm();
    await pressSessionPick(im, undefined, discordAdapter);

    expect(mocks.bindingAttach).toHaveBeenCalled();
    expect(mocks.executeDetach).not.toHaveBeenCalled();
    expect(turnRunner.prewireAttachedSession).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'picker-msg',
      expect.objectContaining({ body: slackUi.cards.control.attachFailed('db locked') }),
    );
  });

  it('无旧 binding → 不 detach, 直接 attach', async () => {
    const im = makeIm();
    await pressSessionPick(im);

    expect(mocks.executeDetach).not.toHaveBeenCalled();
    expect(mocks.bindingAttachWithResult).toHaveBeenCalled();
  });
});

describe('control:start 按钮(免打字重新发起远程控制)', () => {
  async function pressStart(im: ChannelIM): Promise<void> {
    const attach = createCardActionHandler(adapter, cards, turnRunner);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    attach(im)();
    await registeredHandler(handler)({
      messageId: 'exited-card',
      senderId: 'U_NEW',
      buttonId: 'control:start',
      payload: { botAppId: 'BOT1' },
    } as unknown as IMCardActionEvent);
  }

  it('按下 → 新锚点卡 + thread 内选择卡, 原卡不收口(常驻入口可反复按)', async () => {
    const im = makeIm();
    await pressStart(im);

    expect(im.sendInteractiveCard).toHaveBeenNthCalledWith(
      1,
      'U_NEW',
      expect.objectContaining({ title: slackThreadUi().controlAnchorCard.title }),
    );
    expect(im.sendInteractiveCard).toHaveBeenNthCalledWith(2, 'U_NEW', expect.anything(), {
      threadTs: 'm-card',
    });
    expect(im.updateInteractiveCard).not.toHaveBeenCalled();
  });

  it('锚点卡发送失败 → 同样不动原卡(按钮保留可重试)', async () => {
    const im = makeIm();
    im.sendInteractiveCard.mockRejectedValueOnce(new Error('slack 500'));
    await pressStart(im);
    expect(im.updateInteractiveCard).not.toHaveBeenCalled();
  });
});

describe('/permission Full access 确认', () => {
  async function pressPermission(
    im: ChannelIM,
    buttonId: 'permmode:pick' | 'permmode:confirm-full-access' | 'permmode:cancel-full-access',
    overrides: Record<string, string> = {},
  ): Promise<void> {
    const attach = createCardActionHandler(adapter, cards, turnRunner);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    attach(im)();
    await registeredHandler(handler)({
      messageId: 'permission-card',
      senderId: 'U_NEW',
      buttonId,
      payload: {
        sessionId: 'sess-target',
        mode: 'bypassPermissions',
        modeLabel: 'Full access',
        agentKind: 'codex',
        ...overrides,
      },
    } as unknown as IMCardActionEvent);
  }

  it('applies a mode offered by the cold plugin task’s execution computer', async () => {
    const providerId = 'acp-plugin:test:engine';
    const agentDeviceId = 'other-computer';
    mocks.getMaker.mockReturnValue({
      getSessionMeta: vi.fn(async () => ({ agentKind: 'acp', providerId, agentDeviceId })),
    });
    turnRunner.getPermissionModes.mockImplementationOnce(async (_kind, route) =>
      route.agentDeviceId === agentDeviceId ? [{ id: 'plan', displayName: 'Plan' }] : [],
    );

    await pressPermission(makeIm(), 'permmode:pick', { agentKind: 'acp', mode: 'plan', modeLabel: 'Plan' });

    expect(turnRunner.getPermissionModes).toHaveBeenCalledWith('acp', { sessionId: 'sess-target', providerId, agentDeviceId });
    expect(mocks.updatePermissionMode).toHaveBeenCalledWith('sess-target', 'plan');
  });

  it('first replaces the picker with a confirmation card without changing state', async () => {
    const im = makeIm();

    await pressPermission(im, 'permmode:pick');

    expect(mocks.updatePermissionMode).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'permission-card',
      expect.objectContaining({
        title: slackUi.cards.permissionMode.fullAccessConfirmTitle,
        buttons: expect.arrayContaining([
          expect.objectContaining({ id: 'permmode:confirm-full-access', type: 'danger' }),
          expect.objectContaining({ id: 'permmode:cancel-full-access' }),
        ]),
      }),
    );
  });

  it('changes runtime before persistence only after explicit confirmation', async () => {
    const live = { setPermissionMode: vi.fn(async () => {}) };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    const im = makeIm();

    await pressPermission(im, 'permmode:confirm-full-access');

    expect(live.setPermissionMode).toHaveBeenCalledWith('bypassPermissions');
    expect(mocks.updatePermissionMode).toHaveBeenCalledWith('sess-target', 'bypassPermissions');
    expect(live.setPermissionMode.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.updatePermissionMode.mock.invocationCallOrder[0]!,
    );
  });

  it('rolls runtime back and reports failure when persistence fails', async () => {
    const live = { setPermissionMode: vi.fn(async () => {}) };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    mocks.updatePermissionMode.mockRejectedValueOnce(new Error('db locked'));
    const im = makeIm();

    await pressPermission(im, 'permmode:confirm-full-access');

    expect(live.setPermissionMode).toHaveBeenNthCalledWith(1, 'bypassPermissions');
    expect(live.setPermissionMode).toHaveBeenNthCalledWith(2, 'auto');
    expect(im.updateInteractiveCard).toHaveBeenLastCalledWith(
      'permission-card',
      expect.objectContaining({ body: slackUi.cards.permissionMode.failed('db locked') }),
    );
  });

  it('cancels without changing runtime or persistence', async () => {
    const im = makeIm();

    await pressPermission(im, 'permmode:cancel-full-access');

    expect(mocks.updatePermissionMode).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'permission-card',
      expect.objectContaining({ body: slackUi.cards.permissionMode.fullAccessCancelled }),
    );
  });
});

describe('model:pick 持久化失败', () => {
  async function pressModelPick(im: ChannelIM, providerId = 'anthropic', modelId = 'claude-opus-4-7'): Promise<void> {
    const attach = createCardActionHandler(adapter, cards, turnRunner);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    attach(im)();
    await registeredHandler(handler)({
      messageId: 'model-card',
      senderId: 'U_NEW',
      buttonId: 'model:pick',
      payload: {
        sessionId: 'sess-target',
        modelId,
        modelLabel: 'Opus 4.7',
        effort: 'high',
        providerId,
      },
    } as unknown as IMCardActionEvent);
  }

  it('在共享 session 锁内提交 DB 与运行态选择', async () => {
    const lockGate = deferred();
    mocks.withSendToSessionLock.mockImplementationOnce(async (_sessionId, task) => {
      await lockGate.promise;
      return task();
    });
    const im = makeIm();

    const pickPromise = pressModelPick(im);
    await vi.waitFor(() => {
      expect(mocks.withSendToSessionLock).toHaveBeenCalledWith('sess-target', expect.any(Function));
    });
    expect(mocks.updateModelEffort).not.toHaveBeenCalled();
    expect(mocks.applyRuntimeSetModelChange).not.toHaveBeenCalled();

    lockGate.resolve();
    await pickPromise;

    expect(mocks.updateModelEffort).toHaveBeenCalled();
    expect(mocks.applyRuntimeSetModelChange).toHaveBeenCalled();
    expect(mocks.cancelPendingAgentSwitchForSession).toHaveBeenCalledWith('sess-target');
  });

  it('routes a live Pi model card through the window-safe host selection under the existing lock', async () => {
    const live = { agentKind: 'pi', model: 'old-model', setEffort: vi.fn(async () => {}) };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    mocks.readModelRouteSnapshot.mockResolvedValue({ model: 'old-model', effort: 'medium', providerId: 'old-source' });
    const im = makeIm();
    await pressModelPick(im, 'new-source');
    expect(mocks.updateModelEffort).toHaveBeenCalled();
    expect(mocks.applyRuntimeSetModelChange).not.toHaveBeenCalled();
    expect(mocks.applyPiImModelSelectionUnderLock).toHaveBeenCalledExactlyOnceWith(
      'sess-target', 'claude-opus-4-7', 'new-source', expect.objectContaining({ model: 'old-model', providerId: 'old-source' }),
    );
    expect(mocks.applyRuntimeSetModelChange).not.toHaveBeenCalled();
    expect(mocks.withSendToSessionLock).toHaveBeenCalledWith('sess-target', expect.any(Function));
    expect(live.setEffort).toHaveBeenCalledWith('high');
  });

  it('routes a cold Pi model card through the same host selection with its persisted source route', async () => {
    const maker = mocks.getMaker();
    mocks.getMaker.mockReturnValue({ ...maker, getSessionMeta: vi.fn(async () => ({ agentKind: 'pi' })) });
    mocks.readModelRouteSnapshot.mockResolvedValue({ model: 'old-model', effort: 'medium', providerId: 'old-source' });
    const im = makeIm();
    await pressModelPick(im, 'new-source');
    expect(mocks.updateModelEffort).toHaveBeenCalled();
    expect(mocks.applyPiImModelSelectionUnderLock).toHaveBeenCalledExactlyOnceWith(
      'sess-target', 'claude-opus-4-7', 'new-source', expect.objectContaining({ model: 'old-model', providerId: 'old-source' }),
    );
    expect(mocks.applyRuntimeSetModelChange).not.toHaveBeenCalled();
  });

  it('persists the Pi host-selected source when a card target was rerouted', async () => {
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue({ agentKind: 'pi', model: 'old-model' });
    mocks.readModelRouteSnapshot.mockResolvedValue({ model: 'old-model', effort: 'medium', providerId: 'old-source' });
    mocks.applyPiImModelSelectionUnderLock.mockResolvedValueOnce({
      status: 'applied', effectiveProviderId: 'enabled-source',
    });
    await pressModelPick(makeIm(), 'disabled-source');
    expect(mocks.updateModelEffort).toHaveBeenCalledWith(
      'sess-target', 'claude-opus-4-7', 'high', 'enabled-source',
    );
  });

  it('persists the renamed model ID returned by the Pi host selection', async () => {
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue({ agentKind: 'pi', model: 'gpt-6-luna' });
    mocks.readModelRouteSnapshot.mockResolvedValue({ model: 'gpt-6-luna', effort: 'high', providerId: 'openai' });
    mocks.applyPiImModelSelectionUnderLock.mockResolvedValueOnce({
      status: 'applied', effectiveModelId: 'chatgpt/gpt-6-luna', effectiveProviderId: 'openai',
    });
    await pressModelPick(makeIm(), 'openai', 'gpt-6-luna');
    expect(mocks.updateModelEffort).toHaveBeenCalledWith(
      'sess-target', 'chatgpt/gpt-6-luna', 'high', 'openai',
    );
  });

  it('cancels the exact deferred Pi choice if the IM card cannot persist it', async () => {
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue({ agentKind: 'pi', model: 'old-model' });
    mocks.readModelRouteSnapshot.mockResolvedValue({ model: 'old-model', effort: 'medium', providerId: 'old-source' });
    mocks.applyPiImModelSelectionUnderLock.mockResolvedValueOnce({
      status: 'deferred', generation: 7, effectiveProviderId: 'enabled-source',
    });
    mocks.updateModelEffort.mockRejectedValueOnce(new Error('write failed'));
    await pressModelPick(makeIm(), 'disabled-source');
    expect(mocks.cancelPendingSessionRuntimeMutation).toHaveBeenCalledWith('sess-target', 7);
    expect(mocks.applyPiImModelSelectionUnderLock).toHaveBeenCalledTimes(1);
    expect(mocks.markManualOverride).not.toHaveBeenCalled();
  });

  it('在持久化和运行态切换前统一归一化 providerId', async () => {
    const im = makeIm();

    await pressModelPick(im, '  anthropic  ');

    expect(mocks.updateModelEffort).toHaveBeenCalledWith(
      'sess-target',
      'claude-opus-4-7',
      'high',
      'anthropic',
    );
    expect(mocks.applyRuntimeSetModelChange).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'anthropic' }),
    );
  });

  it('IM 模型卡片跨 dynamic Provider 时关闭旧 thread，下一次发送再按新路由创建', async () => {
    const routeA: CodexCustomProviderRoute = {
      providerId: 'provider-a',
      routeId: 'a'.repeat(20),
      modelProviderId: `cindy_custom_${'a'.repeat(20)}`,
      capabilities: { imageGeneration: true },
      responseModels: ['shared-model'],
      routing: {
        upstream: 'https://a.invalid/v1',
        wireProtocol: 'openai-responses',
        authStrategy: 'none',
      },
      responseRoutingByModel: {},
      responseEffortsByModel: {},
      credentialRevision: 1,
    };
    const routeB: CodexCustomProviderRoute = {
      ...routeA,
      providerId: 'provider-b',
      routeId: 'b'.repeat(20),
      modelProviderId: `cindy_custom_${'b'.repeat(20)}`,
      capabilities: { imageGeneration: true },
      responseModels: ['claude-opus-4-7'],
    };
    setCodexAppliedCustomProviderRoutes([routeA, routeB]);
    let livePresent = true;
    const live = {
      id: 'sess-target',
      agentKind: 'codex' as const,
      remoteHostId: null,
      codexProxyActive: true,
      codexThreadModelProviderId: routeA.modelProviderId,
      model: 'shared-model',
      setModel: vi.fn(async () => {}),
      setEffort: vi.fn(async () => {}),
      isTurnRunning: () => false,
    };
    const closeSession = vi.fn(async () => {
      livePresent = false;
    });
    mocks.getSessionProvider.mockReturnValue('provider-a');
    mocks.getMaker.mockReturnValue({
      getSession: () => (livePresent ? live : undefined),
      listActiveSessions: () => (livePresent ? [live] : []),
      closeSession,
      getCapabilities: vi.fn(() => ({ permissionModes: [] })),
    });
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockImplementation(() =>
      livePresent ? live : null,
    );
    mocks.applyRuntimeSetModelChange.mockImplementationOnce(async (input: unknown) => {
      if (!mocks.actualApplyRuntimeSetModelChange) throw new Error('actual runtime switch missing');
      return mocks.actualApplyRuntimeSetModelChange(input as never) as Promise<{
        status: 'applied' | 'deferred';
      }>;
    });
    const im = makeIm();

    await pressModelPick(im, 'provider-b');

    expect(closeSession).toHaveBeenCalledWith('sess-target', 'runtime-refresh');
    expect(live.setModel).not.toHaveBeenCalled();
    expect(mocks.setSessionProvider).toHaveBeenCalledWith('sess-target', 'provider-b');
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'model-card',
      expect.objectContaining({ body: slackUi.cards.model.resolved('Opus 4.7', 'high') }),
    );
  });

  it('busy provider 切换注入 pending hooks，并在 deferred 时不 mid-turn 改 effort', async () => {
    const live = {
      agentKind: 'codex',
      remoteHostId: null,
      model: 'gpt-5.4',
      setModel: vi.fn(async () => {}),
      setEffort: vi.fn(async () => {}),
    };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    mocks.applyRuntimeSetModelChange.mockImplementationOnce(async (input: unknown) => {
      const hooks = input as {
        registerPendingCredentialSwitch?: (
          sessionId: string,
          target: { model: string; providerId: string | null },
        ) => void;
      };
      hooks.registerPendingCredentialSwitch?.('sess-target', {
        model: 'claude-opus-4-7',
        providerId: 'anthropic',
      });
      return { status: 'deferred' as const };
    });
    const im = makeIm();

    await pressModelPick(im);

    expect(mocks.applyRuntimeSetModelChange).toHaveBeenCalledWith(
      expect.objectContaining({
        registerPendingCredentialSwitch: mocks.registerPendingCredentialSwitchForSession,
        clearPendingCredentialSwitch: mocks.clearPendingCredentialSwitchForSession,
        wakeSessionInputQueue: mocks.wakeSessionInputAfterCredentialSwitch,
        getPendingCredentialSwitch: mocks.getPendingCredentialSwitchTarget,
      }),
    );
    expect(mocks.registerPendingCredentialSwitchForSession).toHaveBeenCalledWith('sess-target', {
      model: 'claude-opus-4-7',
      providerId: 'anthropic',
    });
    expect(live.setEffort).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'model-card',
      expect.objectContaining({ body: slackUi.cards.model.resolved('Opus 4.7', 'high') }),
    );
  });

  it('DB 未落盘时不触碰 runtime，并收口失败卡', async () => {
    const live = {
      agentKind: 'claude-code',
      remoteHostId: null,
      model: 'claude-sonnet-4-6',
      setModel: vi.fn(async () => {}),
      setEffort: vi.fn(async () => {}),
    };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    mocks.readModelRouteSnapshot.mockResolvedValueOnce({
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      providerId: 'openrouter',
    });
    mocks.updateModelEffort.mockRejectedValueOnce(new Error('db locked'));
    const im = makeIm();

    await pressModelPick(im);

    expect(mocks.updateModelEffort).toHaveBeenCalledWith(
      'sess-target',
      'claude-opus-4-7',
      'high',
      'anthropic',
    );
    expect(mocks.applyRuntimeSetModelChange).not.toHaveBeenCalled();
    expect(mocks.cancelPendingAgentSwitchForSession).not.toHaveBeenCalled();
    expect(mocks.setSessionProvider).not.toHaveBeenCalled();
    expect(live.setModel).not.toHaveBeenCalled();
    expect(live.setEffort).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'model-card',
      expect.objectContaining({ body: slackUi.cards.model.failed('db locked') }),
    );
  });

  it('runtime setModel 失败时恢复已落盘的旧路由', async () => {
    mocks.readModelRouteSnapshot.mockResolvedValueOnce({
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      providerId: 'openrouter',
    });
    mocks.applyRuntimeSetModelChange.mockRejectedValueOnce(new Error('runtime rejected'));
    const im = makeIm();

    await pressModelPick(im);

    expect(mocks.updateModelEffort).toHaveBeenNthCalledWith(
      1,
      'sess-target',
      'claude-opus-4-7',
      'high',
      'anthropic',
    );
    expect(mocks.updateModelEffort).toHaveBeenNthCalledWith(
      2,
      'sess-target',
      'claude-sonnet-4-6',
      'medium',
      'openrouter',
    );
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'model-card',
      expect.objectContaining({ body: slackUi.cards.model.failed('runtime rejected') }),
    );
    expect(mocks.cancelPendingAgentSwitchForSession).not.toHaveBeenCalled();
  });

  it('选择落地后才写「脱离跟随」手动墓碑', async () => {
    const im = makeIm();

    await pressModelPick(im);

    expect(mocks.markManualOverride).toHaveBeenCalledWith('sess-target');
    expect(mocks.cancelPendingAgentSwitchForSession).toHaveBeenCalledWith('sess-target');
  });

  it('失败回滚的选择不写手动墓碑', async () => {
    mocks.readModelRouteSnapshot.mockResolvedValueOnce({
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      providerId: 'openrouter',
    });
    mocks.applyRuntimeSetModelChange.mockRejectedValueOnce(new Error('runtime rejected'));
    const im = makeIm();

    await pressModelPick(im);

    expect(mocks.markManualOverride).not.toHaveBeenCalled();
    expect(mocks.cancelPendingAgentSwitchForSession).not.toHaveBeenCalled();
  });

  it('墓碑写失败按选择失败处理: 整体回滚并报错', async () => {
    mocks.readModelRouteSnapshot.mockResolvedValueOnce({
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      providerId: 'openrouter',
    });
    mocks.markManualOverride.mockRejectedValueOnce(new Error('db closed'));
    const im = makeIm();

    await pressModelPick(im);

    expect(mocks.updateModelEffort).toHaveBeenNthCalledWith(
      2,
      'sess-target',
      'claude-sonnet-4-6',
      'medium',
      'openrouter',
    );
    expect(mocks.clearPendingCredentialSwitchForSession).toHaveBeenCalledWith('sess-target');
    expect(mocks.cancelPendingAgentSwitchForSession).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'model-card',
      expect.objectContaining({ body: slackUi.cards.model.failed('db closed') }),
    );
  });

  it('live setEffort 失败时恢复 route store 和 live model', async () => {
    const live = {
      agentKind: 'claude-code',
      remoteHostId: null,
      model: 'claude-sonnet-4-6',
      setModel: vi.fn(async () => {}),
      setEffort: vi
        .fn()
        .mockRejectedValueOnce(new Error('effort rejected'))
        .mockResolvedValue(undefined),
    };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    mocks.readModelRouteSnapshot.mockResolvedValueOnce({
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      providerId: 'openrouter',
    });
    const im = makeIm();

    await pressModelPick(im);

    expect(mocks.updateModelEffort).toHaveBeenNthCalledWith(
      1,
      'sess-target',
      'claude-opus-4-7',
      'high',
      'anthropic',
    );
    expect(mocks.updateModelEffort).toHaveBeenNthCalledWith(
      2,
      'sess-target',
      'claude-sonnet-4-6',
      'medium',
      'openrouter',
    );
    expect(mocks.setSessionProvider).toHaveBeenCalledWith('sess-target', 'openrouter');
    expect(live.setModel).toHaveBeenCalledWith('claude-sonnet-4-6', {
      providerId: 'openrouter',
    });
    expect(live.setEffort).toHaveBeenNthCalledWith(1, 'high');
    expect(live.setEffort).toHaveBeenNthCalledWith(2, 'medium');
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'model-card',
      expect.objectContaining({ body: slackUi.cards.model.failed('effort rejected') }),
    );
    expect(mocks.cancelPendingAgentSwitchForSession).not.toHaveBeenCalled();
  });

  it('回滚时保留 DB 快照中明确清空的 provider', async () => {
    const live = {
      agentKind: 'claude-code',
      remoteHostId: null,
      model: 'claude-sonnet-4-6',
      setModel: vi.fn(async () => {}),
      setEffort: vi
        .fn()
        .mockRejectedValueOnce(new Error('effort rejected'))
        .mockResolvedValue(undefined),
    };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    mocks.readModelRouteSnapshot.mockResolvedValueOnce({
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      providerId: null,
    });
    mocks.getSessionProvider.mockReturnValueOnce('stale-provider');
    const im = makeIm();

    await pressModelPick(im);

    expect(mocks.updateModelEffort).toHaveBeenNthCalledWith(
      2,
      'sess-target',
      'claude-sonnet-4-6',
      'medium',
      null,
    );
    expect(mocks.setSessionProvider).toHaveBeenCalledWith('sess-target', null);
    expect(live.setModel).toHaveBeenCalledWith('claude-sonnet-4-6', {
      providerId: null,
    });
  });
});

describe('control:new 新建会话来源持久化', () => {
  async function pressNew(im: ChannelIM, testAdapter = adapter): Promise<void> {
    const attach = createCardActionHandler(testAdapter, cards, turnRunner);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    attach(im)();
    await registeredHandler(handler)({
      messageId: 'picker-msg',
      senderId: 'U_NEW',
      buttonId: 'control:new',
      scopeKey: 'anchor-new.ts',
      payload: {
        botAppId: 'BOT1',
        workingDir: 'E:\\proj',
        displayName: 'proj',
        anchorMessageId: 'anchor-new',
      },
    } as unknown as IMCardActionEvent);
  }

  it('creates exactly one session from the latest IM defaults and checks the source after resolving the route', async () => {
    const create = mocks.getMaker().createSession;
    const im = makeIm();
    const defaults = { model: 'claude-test', effort: 'high', fastMode: 'ultrafast', permissionMode: 'plan', providerId: 'chosen' } as const;
    mocks.getDesktopCcPrefs.mockResolvedValueOnce(defaults);
    await pressNew(im);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(expect.objectContaining(defaults));
    mocks.getDesktopCcPrefs.mockImplementationOnce(async register => {
      register?.(() => { throw Error('connection changed'); });
      return defaults;
    });
    await pressNew(im);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('thread 模式新建后持久化 desktop 默认 provider 并写 route store', async () => {
    mocks.getDesktopCcPrefs.mockReturnValue({
      providerId: 'anthropic',
      model: 'claude-opus-4-7',
      effort: 'high',
      permissionMode: 'acceptEdits',
      fastMode: false,
    });
    const im = makeIm();

    await pressNew(im);

    expect(mocks.updateModelEffort).toHaveBeenCalledWith(
      'sess-new',
      'claude-opus-4-7',
      'high',
      'anthropic',
    );
    expect(mocks.setSessionProvider).toHaveBeenCalledWith('sess-new', 'anthropic');
  });

  it('普通模式新建后持久化 desktop 默认 provider 并写 route store', async () => {
    mocks.getDesktopCcPrefs.mockReturnValue({
      providerId: 'openrouter',
      model: 'openrouter/anthropic/claude-sonnet-4',
      effort: 'medium',
      permissionMode: 'acceptEdits',
      fastMode: true,
    });
    const plainAdapter = {
      ...adapter,
      threadScoped: false,
    } as ImChannelAdapter;
    const im = makeIm();

    await pressNew(im, plainAdapter);

    expect(mocks.updateModelEffort).toHaveBeenCalledWith(
      'sess-new',
      'openrouter/anthropic/claude-sonnet-4',
      'medium',
      'openrouter',
    );
    expect(mocks.setSessionProvider).toHaveBeenCalledWith('sess-new', 'openrouter');
  });

  it('新建后 provider 持久化失败会关闭刚创建的 active session 且不 attach', async () => {
    mocks.getDesktopCcPrefs.mockReturnValue({
      providerId: 'openrouter',
      model: 'openrouter/anthropic/claude-sonnet-4',
      effort: 'medium',
      permissionMode: 'acceptEdits',
      fastMode: true,
    });
    mocks.updateModelEffort.mockRejectedValueOnce(new Error('db locked'));
    const plainAdapter = {
      ...adapter,
      threadScoped: false,
    } as ImChannelAdapter;
    const im = makeIm();

    await pressNew(im, plainAdapter);

    expect(mocks.closeSession).toHaveBeenCalledWith('sess-new');
    expect(mocks.bindingAttach).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'picker-msg',
      expect.objectContaining({ body: slackUi.cards.control.attachFailed('db locked') }),
    );
  });
});

describe('control:thread-exit 收口卡', () => {
  it('退出后收口卡标题保留曾控制的 session 名 + 带发起按钮', async () => {
    vi.mocked(readSessionTitle).mockResolvedValue('修复登录 bug');
    const attach = createCardActionHandler(adapter, cards, turnRunner);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    const im = makeIm();
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    attach(im)();
    await registeredHandler(handler)({
      messageId: 'root-card',
      senderId: 'U_NEW',
      buttonId: 'control:thread-exit',
      scopeKey: 'root.ts',
      payload: { botAppId: 'BOT1' },
    } as unknown as IMCardActionEvent);

    expect(mocks.executeDetach).toHaveBeenCalledWith(
      expect.objectContaining({ scopeKey: 'root.ts', userId: 'U_NEW' }),
      'slack-slash',
    );
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'root-card',
      expect.objectContaining({
        title: '🧵 修复登录 bug',
        buttons: [expect.objectContaining({ id: 'control:start' })],
      }),
    );
  });
});

describe('control:new 新建会话（非 threadScoped 分支 — feishu 实际路径）', () => {
  const feishuAdapter = {
    channel: 'feishu',
    threadScoped: false,
    ui: slackUi,
    config: { agentKind: 'claude-code', defaultModel: 'm', defaultPermissionMode: 'acceptEdits' },
  } as unknown as ImChannelAdapter;

  async function pressControlNew(
    im: ChannelIM,
    overrides?: Partial<IMCardActionEvent>,
    testAdapter: ImChannelAdapter = feishuAdapter,
  ): Promise<void> {
    const attach = createCardActionHandler(testAdapter, cards, turnRunner);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    attach(im)();
    await registeredHandler(handler)({
      messageId: 'ctr-new',
      senderId: 'g/oc_12345/omt_t1',
      chatId: 'oc_12345',
      buttonId: 'control:new',
      scopeKey: '',
      payload: {
        botAppId: 'BOT1',
        workingDir: 'E:/Cindy/cindy',
        displayName: 'cindy',
      },
      ...overrides,
    } as IMCardActionEvent);
  }

  function setupDesktopPrefs(prefs: DesktopCcPrefs): ReturnType<typeof vi.fn> {
    mocks.getDesktopCcPrefs.mockReturnValue(prefs);
    const createSession = vi.fn(async () => ({ id: 'sess-new' }));
    mocks.getMaker.mockReturnValue({ createSession, closeSession: mocks.closeSession });
    return createSession;
  }

  it('feishu 群 /ctr：权限档用渠道设置（默认 auto），providerId 随桌面偏好传入 createSession', async () => {
    const createSession = setupDesktopPrefs({
      model: 'deepseek-v4-pro',
      providerId: 'deepseek',
      effort: 'max',
      permissionMode: 'bypassPermissions',
      fastMode: false,
    });
    mocks.resolveLenientSessionRoute.mockResolvedValue({
      model: 'deepseek-v4-pro',
      providerId: 'deepseek',
      effort: 'max',
      degraded: false,
    });

    await pressControlNew(makeIm());

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'deepseek-v4-pro',
        providerId: 'deepseek',
        permissionMode: 'auto',
      }),
    );
  });

  it('卡片发出后项目被移除：不新建任务，卡片换成最新的项目列表', async () => {
    const createSession = setupDesktopPrefs({
      model: 'm', providerId: null, effort: 'high', permissionMode: 'auto', fastMode: false,
    });
    mocks.isControlProjectRemoved.mockResolvedValueOnce(true);
    const im = makeIm();

    await pressControlNew(im);

    expect(mocks.isControlProjectRemoved).toHaveBeenLastCalledWith('E:/Cindy/cindy');
    expect(createSession).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledTimes(1);
    expect(im.updateInteractiveCard).toHaveBeenCalledWith('ctr-new', expect.anything());
  });

  it('feishu 私聊 /ctr：权限档保持 desktop 偏好', async () => {
    const createSession = setupDesktopPrefs({
      model: 'deepseek-v4-pro',
      providerId: 'deepseek',
      effort: 'max',
      permissionMode: 'bypassPermissions',
      fastMode: false,
    });
    mocks.resolveLenientSessionRoute.mockResolvedValue({
      model: 'deepseek-v4-pro',
      providerId: 'deepseek',
      effort: 'max',
      degraded: false,
    });

    await pressControlNew(makeIm(), { chatId: 'ou_peer_openid', senderId: 'ou_user1' });

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'deepseek',
        permissionMode: 'bypassPermissions',
      }),
    );
  });

  it('桌面偏好缺 providerId 时仍走隐式路由（不传 providerId，与修复前一致）', async () => {
    const createSession = setupDesktopPrefs({
      model: 'deepseek-v4-pro',
      providerId: null,
      effort: 'max',
      permissionMode: 'bypassPermissions',
      fastMode: false,
    });
    mocks.resolveLenientSessionRoute.mockResolvedValue({
      model: 'deepseek-v4-pro',
      providerId: null,
      effort: 'max',
      degraded: false,
    });

    await pressControlNew(makeIm());

    expect(createSession).toHaveBeenCalledTimes(1);
    const arg = createSession.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.model).toBe('deepseek-v4-pro');
    expect(arg.providerId).toBeUndefined();
  });
});

describe('ACP 插件引擎 IM 卡片模型准入与权限模式 (PR #12927 P2 回归)', () => {
  const PLUGIN_PROVIDER = 'acp-plugin:_ns__local__agy-acp:agy';

  it('rejects a disabled ACP model from a stale /model card without mutating DB or live session', async () => {
    mocks.readModelRouteSnapshot.mockResolvedValue({
      model: 'gemini-3-flash',
      effort: 'medium',
      providerId: PLUGIN_PROVIDER,
    });
    const live = { agentKind: 'acp', setModel: vi.fn(async () => {}), setEffort: vi.fn(async () => {}) };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    mocks.listPluginEngineViewsForAdmission.mockResolvedValue([
      {
        key: '_ns__local__agy-acp:agy',
        providerId: PLUGIN_PROVIDER,
        name: 'Antigravity',
        availability: { state: 'ready' },
        models: [
          { id: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['medium'], defaultEffort: 'medium' },
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'], defaultEffort: 'high' },
        ],
        disabledModels: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
        permissionModes: [{ id: 'default', displayName: 'Default', description: '' }],
        defaultPermissionMode: 'default',
      },
    ]);

    const im = makeIm();
    const attach = createCardActionHandler(adapter, cards, turnRunner);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    attach(im)();
    await registeredHandler(handler)({
      messageId: 'model-card',
      senderId: 'U_NEW',
      buttonId: 'model:pick',
      payload: {
        sessionId: 'sess-acp',
        modelId: 'gemini-4-neon',
        modelLabel: 'Gemini 4 Neon',
        providerId: PLUGIN_PROVIDER,
      },
    } as unknown as IMCardActionEvent);

    expect(mocks.listPluginEngineViewsForAdmission).toHaveBeenCalledWith(PLUGIN_PROVIDER, 'gemini-4-neon');
    expect(mocks.updateModelEffort).not.toHaveBeenCalled();
    expect(live.setModel).not.toHaveBeenCalled();
    expect(mocks.markManualOverride).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'model-card',
      expect.objectContaining({ body: expect.stringContaining('关闭') }),
    );
  });

  it.each([
    { speeds: ['standard', 'fast'], expected: true },
    { speeds: undefined, expected: false },
  ])('keeps the task speed only where the picked ACP model offers it ($expected)', async ({ speeds, expected }) => {
    mocks.readModelRouteSnapshot.mockResolvedValue({ model: 'a', effort: 'medium', providerId: PLUGIN_PROVIDER, fastMode: true });
    let speed: boolean = false;
    const live = {
      agentKind: 'acp', setModel: vi.fn(async () => {}), setEffort: vi.fn(async () => {}),
      getFastMode: () => speed, setFastMode: vi.fn(async (next: boolean) => { speed = next; }),
    };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    mocks.listPluginEngineViewsForAdmission.mockResolvedValue([{
      key: '_ns__local__agy-acp:agy', providerId: PLUGIN_PROVIDER, name: 'Engine', availability: { state: 'available' },
      models: [{ id: 'b', displayName: 'B', ...(speeds ? { speeds } : {}) }],
      permissionModes: [{ id: 'default', displayName: 'Default', description: '' }], defaultPermissionMode: 'default',
    }]);
    const im = makeIm();
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => { handler = cb; return () => {}; });
    createCardActionHandler(adapter, cards, turnRunner)(im)();
    await registeredHandler(handler)({
      messageId: 'model-card', senderId: 'U_NEW', buttonId: 'model:pick',
      payload: { sessionId: 'sess-acp', modelId: 'b', modelLabel: 'B', providerId: PLUGIN_PROVIDER },
    } as unknown as IMCardActionEvent);
    expect(live.setModel).toHaveBeenCalledWith('b', undefined);
    expect(speed).toBe(expected);
    expect(mocks.updateModelEffort).toHaveBeenLastCalledWith('sess-acp', 'b', '', undefined, expected);
  });

  it('keeps the ACP model with a localized notice when the local catalog cannot be confirmed', async () => {
    mocks.readModelRouteSnapshot.mockResolvedValue({
      model: 'deepseek-v4',
      effort: 'high',
      providerId: PLUGIN_PROVIDER,
    });
    const live = { agentKind: 'acp', setModel: vi.fn(async () => {}), setEffort: vi.fn(async () => {}) };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    mocks.pluginEngineSettingsOf.mockReturnValue({ disabledModels: ['gemini-no-levels'] });
    mocks.listPluginEngineViewsForAdmission.mockResolvedValue([
      {
        key: '_ns__local__agy-acp:agy',
        providerId: PLUGIN_PROVIDER,
        name: 'Antigravity',
        availability: { state: 'available' },
        models: [],
        defaultModelAllowed: false,
        permissionModes: [{ id: 'default', displayName: 'Default', description: '' }],
        defaultPermissionMode: 'default',
      },
    ]);

    const im = makeIm();
    const attach = createCardActionHandler(adapter, cards, turnRunner);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    attach(im)();
    await registeredHandler(handler)({
      messageId: 'model-card',
      senderId: 'U_NEW',
      buttonId: 'model:pick',
      payload: {
        sessionId: 'sess-acp',
        modelId: 'deepseek-v4',
        modelLabel: 'DeepSeek V4',
        providerId: PLUGIN_PROVIDER,
      },
    } as unknown as IMCardActionEvent);

    expect(mocks.updateModelEffort).not.toHaveBeenCalled();
    expect(live.setModel).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'model-card',
      expect.objectContaining({ body: expect.stringContaining('模型列表暂无法确认') }),
    );
    const body = (im.updateInteractiveCard as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1]?.body as string;
    expect(body).not.toContain('重新选择模型');
  });

  it('accepts engine-declared ACP permission modes such as acceptEdits via session-scoped getPermissionModes', async () => {
    mocks.getMaker.mockReturnValue({
      getSessionMeta: vi.fn(async () => ({
        agentKind: 'acp',
        providerId: PLUGIN_PROVIDER,
        agentDeviceId: null,
      })),
    });
    const live = { setPermissionMode: vi.fn(async () => {}) };
    (turnRunner.getMakerSessionById as ReturnType<typeof vi.fn>).mockReturnValue(live);
    const getPermissionModes = vi.fn(async () => [
      { id: 'default' as const, displayName: 'Default', description: '' },
      { id: 'acceptEdits' as const, displayName: 'Accept edits', description: '' },
      { id: 'bypassPermissions' as const, displayName: 'Full access', description: '' },
    ]);
    const runnerWithModes = { ...turnRunner, getPermissionModes } as unknown as ImTurnRunner;

    const im = makeIm();
    const attach = createCardActionHandler(adapter, cards, runnerWithModes);
    let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
    (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    attach(im)();
    await registeredHandler(handler)({
      messageId: 'perm-card-acp',
      senderId: 'U_NEW',
      buttonId: 'permmode:pick',
      payload: {
        sessionId: 'sess-acp',
        mode: 'acceptEdits',
        modeLabel: 'Accept edits',
        agentKind: 'acp',
      },
    } as unknown as IMCardActionEvent);

    expect(getPermissionModes).toHaveBeenCalledWith('acp', {
      sessionId: 'sess-acp',
      providerId: PLUGIN_PROVIDER,
      agentDeviceId: null,
    });
    expect(live.setPermissionMode).toHaveBeenCalledWith('acceptEdits');
    expect(mocks.updatePermissionMode).toHaveBeenCalledWith('sess-acp', 'acceptEdits');
  });
});
