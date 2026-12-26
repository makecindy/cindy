import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelIM, IMCardActionEvent, IMMessageEvent } from '@cindy/im';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  bindingGet: vi.fn(() => null),
  bindingAttach: vi.fn(async () => {}),
  bindingAttachWithResult: vi.fn(async () => ({ displaced: null })),
  executeDetach: vi.fn(async () => ({ wasAttached: false, targetSessionId: null })),
  getMaker: vi.fn(),
  createSession: vi.fn(async () => ({ id: 'sess-new', model: 'm', agentKind: 'claude-code' })),
  resolveLenientSessionRoute: vi.fn(),
  resolveNewTaskDefaultModelRoute: vi.fn(async () => ({
    model: 'claude-sonnet-4-6',
    providerId: null,
  })),
  getDesktopCcPrefs: vi.fn(() => null),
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
vi.mock('electron-store', () => ({ default: class ElectronStore {} }));
vi.mock('../../../logger', () => ({ createLogger: () => mocks.logger }));
vi.mock('../../../maker-host', () => ({ getMaker: mocks.getMaker }));
vi.mock('../../../maker-host/model-route-guard-live', () => ({
  resolveLenientSessionRoute: mocks.resolveLenientSessionRoute,
  resolveNewTaskDefaultModelRoute: mocks.resolveNewTaskDefaultModelRoute,
}));
vi.mock('../../index', () => ({ getDesktopCcPrefs: mocks.getDesktopCcPrefs }));
vi.mock('../controlProjects', () => ({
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
vi.mock('../sessionSummary', () => ({ generateTakeoverSummary: vi.fn(async () => 'brief') }));
vi.mock('../sessionRepo', () => ({
  readModelRouteSnapshot: vi.fn(async () => null),
  readPermissionMode: vi.fn(async () => 'auto'),
  switchSessionWorkingDir: vi.fn(async () => {}),
  touchUserSent: vi.fn(async () => {}),
  updateModelEffort: vi.fn(async () => {}),
  updatePermissionMode: vi.fn(async () => {}),
}));
vi.mock('../../defaultSettingsStore', () => ({
  readImDefaultSettings: () => ({ groupPermissionMode: 'auto' }),
}));
vi.mock('../../../maker-host/session-provider-store', () => ({
  getSessionProvider: vi.fn(() => null),
  normalizeSessionProviderId: (providerId: string | null | undefined) =>
    providerId === undefined ? undefined : providerId?.trim() || null,
  setSessionProvider: vi.fn(),
}));
vi.mock('../../../maker-ipc/runtimeSetModel', () => ({
  applyRuntimeSetModelChange: vi.fn(async () => ({ status: 'applied' })),
}));
vi.mock('../../../maker-ipc/register', () => ({
  applyPiImModelSelectionUnderLock: vi.fn(async () => ({ status: 'applied' })),
  cancelPendingAgentSwitchForSession: vi.fn(),
  isSessionInTurn: vi.fn(() => false),
  registerPendingCredentialSwitchForSession: vi.fn(),
  clearPendingCredentialSwitchForSession: vi.fn(),
  wakeSessionInputAfterCredentialSwitch: vi.fn(),
  getPendingCredentialSwitchTarget: vi.fn(() => undefined),
  withSendToSessionLock: vi.fn(async (_sessionId: string, task: () => Promise<unknown>) => task()),
}));
vi.mock('../../../maker-ipc/sessionRuntimeControl', () => ({
  cancelPendingSessionRuntimeMutation: vi.fn(() => true),
}));
vi.mock('../pendingInteractions', () => ({
  resolvePending: vi.fn(() => false),
  lookupPending: vi.fn(() => null),
}));

import { ui as feishuUi } from '../../feishu/uiText';
import * as control from '../../../maker-ipc/register';
import { getMaker } from '../../../maker-host';
import { resolveLenientSessionRoute, resolveNewTaskDefaultModelRoute } from '../../../maker-host/model-route-guard-live';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';

bindImRuntimeFixture({
  maker: getMaker,
  sessionControl: control,
  resolveLenientSessionRoute: (...args) => resolveLenientSessionRoute(...args),
  resolveNewTaskDefaultModelRoute: (...args) => resolveNewTaskDefaultModelRoute(...args),
  createSession: options => getMaker().createSession(options),
});

import { createMessageHandler } from '../messageHandler';
import { createSlashHandlers } from '../slashCommands';
import type { ImSessionRepo } from '../sessionRepo';
import { createCardActionHandler } from '../cardActionHandler';
import { enterControl, exitControl, isInControl } from '../controlState';
import {
  activateImAccountBoundary,
  captureImAccountGeneration,
  waitForImAccountGenerationIdle,
} from '../../accountBoundary';
import type { ImCardBuilders } from '../cardBuilders';
import type { ImChannelAdapter } from '../types';
import type { ImTurnRunner } from '../turnRunner';

function makeIm() {
  const im = {
    sendText: vi.fn(async () => ({ messageId: 'm-text' })),
    sendMarkdownText: vi.fn(async () => ({ messageId: 'm-md' })),
    sendInteractiveCard: vi.fn(async () => ({ messageId: 'm-card' })),
    updateInteractiveCard: vi.fn(async () => {}),
    patchMarkdownCard: vi.fn(async () => {}),
    onCardAction: vi.fn(),
    onMessage: vi.fn(),
  };
  return im as unknown as ChannelIM & typeof im;
}

const cards = {
  buildResolvedCard: (text: string) => ({ title: 'resolved', body: text, buttons: [] }),
  buildControlPickerCard: vi.fn(() => ({ title: 'picker', body: '', buttons: [] })),
  buildControlSessionPickerCard: vi.fn(),
} as unknown as ImCardBuilders;

const turnRunner = {
  getMakerSessionById: vi.fn(() => null),
  prewireAttachedSession: vi.fn(async () => {}),
} as unknown as ImTurnRunner;

const feishuAdapter = {
  channel: 'feishu',
  ui: feishuUi,
  config: { agentKind: 'claude-code', defaultModel: 'm', defaultPermissionMode: 'auto' },
} as unknown as ImChannelAdapter;

async function press(
  im: ChannelIM,
  event: Partial<IMCardActionEvent>,
  adapter: ImChannelAdapter = feishuAdapter,
): Promise<void> {
  const attach = createCardActionHandler(adapter, cards, turnRunner);
  let handler: ((e: IMCardActionEvent) => Promise<void>) | null = null;
  (im.onCardAction as ReturnType<typeof vi.fn>).mockImplementation((cb) => {
    handler = cb;
    return () => {};
  });
  attach(im)();
  if (!handler) throw new Error('card action handler 未注册');
  const generation = captureImAccountGeneration();
  await (handler as (e: IMCardActionEvent) => Promise<void>)(event as IMCardActionEvent);
  if (generation !== null) await waitForImAccountGenerationIdle(generation);
}

const SESSION_PICK: Partial<IMCardActionEvent> = {
  messageId: 'om_picker',
  buttonId: 'control:session-pick',
  chatId: 'oc_chat1',
  payload: {
    botAppId: 'cli_abc',
    sessionId: 'sess-target',
    sessionTitle: '某个任务',
    displayName: 'proj',
  },
};

const CONTROL_NEW: Partial<IMCardActionEvent> = {
  messageId: 'om_picker',
  buttonId: 'control:new',
  chatId: 'oc_chat1',
  payload: { botAppId: 'cli_abc', workingDir: '/tmp/proj', displayName: 'proj' },
};

beforeEach(() => {
  vi.clearAllMocks();
  activateImAccountBoundary();
  mocks.getMaker.mockReturnValue({
    createSession: mocks.createSession,
    closeSession: vi.fn(async () => {}),
    getCapabilities: vi.fn(() => ({ permissionModes: [{ id: 'auto' }] })),
  });
  mocks.resolveLenientSessionRoute.mockImplementation(
    async (_agent: string, model: string | undefined, providerId: string | null) => ({
      model,
      providerId,
      degraded: false,
    }),
  );
});

describe('飞书群卡片 lane 丢失时的 /ctr fail-closed', () => {
  it('control:session-pick: 群卡 + senderId 是私聊 open_id ⇒ 不建绑定, 提示重发 /ctr', async () => {
    const im = makeIm();

    await press(im, { ...SESSION_PICK, senderId: 'ou_owner' });

    expect(mocks.bindingAttach).not.toHaveBeenCalled();
    expect(mocks.bindingAttachWithResult).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'om_picker',
      expect.objectContaining({ body: feishuUi.cards.control.staleGroupCard }),
    );
  });

  it('control:new: 同样拒绝, 且不新建会话(不留孤儿 session)', async () => {
    const im = makeIm();

    await press(im, { ...CONTROL_NEW, senderId: 'ou_owner' });

    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.bindingAttach).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'om_picker',
      expect.objectContaining({ body: feishuUi.cards.control.staleGroupCard }),
    );
  });

  it('senderId 是话题 lane 时照常放行(正常路径不受影响)', async () => {
    const im = makeIm();

    await press(im, { ...SESSION_PICK, senderId: 'g/oc_chat1/omt_t1' });

    expect(mocks.bindingAttach).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'feishu', userId: 'g/oc_chat1/omt_t1' }),
      'sess-target',
      expect.anything(),
    );
  });

  it('DM 卡(chatId 是对方 open_id)按 open_id 记账, 不被拦', async () => {
    const im = makeIm();

    await press(im, { ...SESSION_PICK, chatId: 'ou_owner', senderId: 'ou_owner' });

    expect(mocks.bindingAttach).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'feishu', userId: 'ou_owner' }),
      'sess-target',
      expect.anything(),
    );
  });
});

// #13839: 卡片被 fail-closed 收口时它已经不存在, 而消息门在 /ctr 锁存在期间吞掉该
// 身份的每一条输入 —— 不放锁, 一次失败的选择就把整个对话锁死(只有重启进程解得开)。
// 最小失败输入: 锁已进入 + 点一张认不出话题的群卡。tier: unit。
describe('控制动作收尾后放掉 /ctr 锁', () => {
  afterEach(() => {
    exitControl('cli_abc', 'ou_owner');
  });

  it('拒绝建绑定后放锁, 用户还能在这个会话里继续说话', async () => {
    const im = makeIm();
    enterControl('cli_abc', 'ou_owner');

    await press(im, { ...SESSION_PICK, senderId: 'ou_owner' });

    expect(mocks.bindingAttach).not.toHaveBeenCalled();
    expect(im.updateInteractiveCard).toHaveBeenCalledWith(
      'om_picker',
      expect.objectContaining({ body: feishuUi.cards.control.staleGroupCard }),
    );
    expect(isInControl('cli_abc', 'ou_owner')).toBe(false);
  });

  it('control:new 中途抛出(路由解析失败)也放锁, 接管没成不等于对话不能用', async () => {
    const im = makeIm();
    enterControl('cli_abc', 'ou_owner');
    mocks.resolveLenientSessionRoute.mockRejectedValueOnce(new Error('route lookup failed'));

    await press(im, { ...CONTROL_NEW, senderId: 'ou_owner' });

    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(isInControl('cli_abc', 'ou_owner')).toBe(false);
  });

  // 边界(不是先红后绿证据): 放锁只包住终态动作。选工作区这一步还必须留着锁,
  // 否则用户在选择过程中发的消息会漏进 agent —— 那是 /ctr「原子化」的承诺。
  it('非终态的 control:pick 不放锁', async () => {
    const im = makeIm();
    enterControl('cli_abc', 'ou_owner');

    await press(im, { ...SESSION_PICK, buttonId: 'control:pick', payload: {
      botAppId: 'cli_abc', workingDir: '/tmp/proj', displayName: 'proj',
    }, senderId: 'ou_owner' });

    expect(isInControl('cli_abc', 'ou_owner')).toBe(true);
  });
});

describe('公共对话(服务器频道)里的接管 / 项目卡片', () => {
  it.each(['control:session-pick', 'control:new'])(
    '旧卡片的 %s 按钮不执行',
    async (buttonId) => {
      const im = makeIm();
      const adapter = {
        ...feishuAdapter,
        blocksLocalTaskAccess: (userId: string) => userId.startsWith('g/'),
      } as unknown as ImChannelAdapter;

      await press(
        im,
        { ...SESSION_PICK, buttonId, senderId: 'g/200000000000000001/300000000000000001' },
        adapter,
      );

      expect(mocks.bindingAttach).not.toHaveBeenCalled();
      expect(mocks.bindingAttachWithResult).not.toHaveBeenCalled();
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(im.updateInteractiveCard).not.toHaveBeenCalled();
    },
  );
});

it('recovers the owner DM picker without letting late cards take over', async () => {
  const im = makeIm();
  const adapter: ImChannelAdapter = { ...feishuAdapter, im, output: { kind: 'rich-card', im } };
  const runner = { ...turnRunner, runAgentTurn: vi.fn(async () => {}) };
  const slash = createSlashHandlers(adapter, {} as ImSessionRepo, cards, runner);
  createMessageHandler(adapter, slash, runner)(im);
  const receive = vi.mocked(im.onMessage).mock.calls[0][0];
  const send = (text: string) => receive({
    channelName: 'feishu', contextId: 'cli_abc', senderId: 'ou_owner', chatId: 'oc_chat1',
    messageId: 'om_in', text, attachments: [], unsupported: [],
  } as IMMessageEvent);
  const pick = (messageId: string) => press(im, { ...SESSION_PICK, senderId: 'ou_owner', messageId });
  im.sendInteractiveCard.mockResolvedValueOnce({ messageId: 'old' });
  await send('/ctr');
  await send('/ctr retry');
  expect(im.sendInteractiveCard).toHaveBeenCalledTimes(2);
  await pick('old');
  expect(mocks.bindingAttach).not.toHaveBeenCalled();
  await pick('m-card');
  expect(mocks.bindingAttach).toHaveBeenCalledWith(
    { channel: 'feishu', userId: 'ou_owner', botContextId: 'cli_abc' }, 'sess-target', expect.anything(),
  );
  await send('/ctr');
  await send('/exitctr now');
  expect(mocks.executeDetach).toHaveBeenCalled();
  await pick('m-card');
  expect(mocks.bindingAttach).toHaveBeenCalledTimes(1);
  await send('hello');
  expect(runner.runAgentTurn).toHaveBeenCalledTimes(1);
  await send('/ctr');
  im.sendInteractiveCard.mockRejectedValueOnce(new Error('send failed'));
  await send('/ctr');
  await send('after failed send');
  expect(runner.runAgentTurn).toHaveBeenCalledTimes(2);
});
