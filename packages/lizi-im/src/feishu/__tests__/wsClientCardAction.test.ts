import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFeishuSdk } from '../sdk.js';

import { feishuEvents } from '../events.js';
import type { IMCardActionEvent, IMMessageEvent, IMHost } from '../../types.js';
import { createFeishuScope, runInScope } from '../moduleScope.js';

type EventHandler = (data: unknown) => Promise<unknown> | unknown;

const mocks = {
  options: [] as Array<{ onReady?: () => void }>,
  start: vi.fn(async () => undefined),
  close: vi.fn(),
  bindClient: vi.fn(),
  unbindClient: vi.fn(),
  getBoundClient: vi.fn(() => null),
  sendText: vi.fn(async () => ({ messageId: 'om_sent' })),
  replyText: vi.fn(async () => ({ messageId: 'om_reply' })),
  openThread: vi.fn(async () => ({ messageId: 'om_opener', threadId: 'omt_new' })),
  pushReplyAnchor: vi.fn(),
  pushPatchableOpener: vi.fn(),
  resolveCardLane: vi.fn<(messageId: string, chatId: string) => string | null>(
    () => null,
  ),
  firstAllowed: vi.fn<() => string | null>(() => null),
  readOwnerOpenId: vi.fn<() => string | null>(() => null),
  clearOwner: vi.fn(),
  checkOwner: vi.fn((senderOpenId: string) => {
    void senderOpenId;
    return false;
  }),
  tryClaimOwner: vi.fn(() => false),
  eventHandlers: {} as Record<string, EventHandler>,
  log: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
};

vi.doMock('@larksuiteoapi/node-sdk', () => ({
  WSClient: class {
    readonly start = mocks.start;
    readonly close = mocks.close;

    constructor(options: { onReady?: () => void }) {
      mocks.options.push(options);
    }
  },
  EventDispatcher: class {
    register(handlers: Record<string, EventHandler>): this {
      mocks.eventHandlers = handlers;
      return this;
    }
  },
  LoggerLevel: { info: 'info' },
  Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' },
}));

vi.doMock('../outbound.js', () => ({
  bindClient: mocks.bindClient,
  unbindClient: mocks.unbindClient,
  getBoundClient: mocks.getBoundClient,
  getAccountEpoch: () => 1,
  sendText: mocks.sendText,
  replyText: mocks.replyText,
  openThread: mocks.openThread,
  pushReplyAnchor: mocks.pushReplyAnchor,
  pushPatchableOpener: mocks.pushPatchableOpener,
  resolveCardLane: mocks.resolveCardLane,
  sendCardRaw: async () => ({ messageId: 'om_business' }),
}));

vi.doMock('../ownerGuard.js', () => ({
  firstAllowed: mocks.firstAllowed,
  clear: mocks.clearOwner,
  check: mocks.checkOwner,
  tryClaimOwner: mocks.tryClaimOwner,
}));

vi.doMock('../storage.js', () => ({
  readOwnerOpenId: mocks.readOwnerOpenId,
  readAppId: () => credentials.appId,
}));

vi.doMock('../moduleScope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../moduleScope.js')>()),
  getLog: () => mocks.log,
}));

let wsClient: typeof import('../wsClient.js');
let sendManagedCard: typeof import('../managedCards.js')['sendManagedCard'];

const credentials = {
  appId: 'cli_card_test',
  appSecret: 'secret',
  service: 'feishu' as const,
};

const OWNER = 'ou_owner';

function cardActionPayload(overrides: {
  operatorOpenId?: string;
  messageId?: string;
  chatId?: string;
  buttonId?: string;
} = {}) {
  return {
    operator: { open_id: overrides.operatorOpenId ?? OWNER },
    context: {
      open_message_id: overrides.messageId ?? 'om_card1',
      open_chat_id: overrides.chatId ?? 'oc_chat1',
    },
    action: {
      value: { id: overrides.buttonId ?? 'control:exit', botAppId: 'cli_card_test' },
    },
  };
}

async function connect(): Promise<void> {
  const connecting = wsClient.start(credentials, { announceLifecycle: false });
  mocks.options.at(-1)?.onReady?.();
  await connecting;
}

function collectCardActions(): IMCardActionEvent[] {
  const events: IMCardActionEvent[] = [];
  feishuEvents.on('cardAction', (e) => events.push(e));
  return events;
}

async function settleImmediate(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(async () => {
  await wsClient.stop({ announceOffline: false, reason: 'test-reset' });
  mocks.options.length = 0;
  mocks.eventHandlers = {};
  vi.clearAllMocks();
  feishuEvents.removeAllListeners('cardAction');
  mocks.firstAllowed.mockReturnValue(OWNER);
  mocks.checkOwner.mockImplementation((id: string) => id === OWNER);
  mocks.resolveCardLane.mockReturnValue(null);
});

afterEach(async () => {
  await wsClient.stop({ announceOffline: false, reason: 'test-cleanup' });
  feishuEvents.removeAllListeners('cardAction');
});

beforeAll(async () => {
  await loadFeishuSdk();
  wsClient = await import('../wsClient.js');
  ({ sendManagedCard } = await import('../managedCards.js'));
});

afterAll(() => {
  vi.doUnmock('@larksuiteoapi/node-sdk');
  vi.doUnmock('../outbound.js');
  vi.doUnmock('../ownerGuard.js');
  vi.doUnmock('../storage.js');
  vi.doUnmock('../moduleScope.js');
});

describe('feishu card action inbound', () => {
  // #10050 integration: actual SDK-registered handler, no pending ask Promise.
  // The old 3 tests only exercised built-in owner-only controls.
  it('routes a registered member checker through message ingress, never through system controls', async () => {
    let saved: string | null = null;
    const scope = createFeishuScope({ guests: true, host: {
      managedCards: { read: () => saved, write: (_key: string, next: string) => { saved = next; }, clear: () => { saved = null; } },
    } as unknown as IMHost });
    await runInScope(scope, async () => {
      await connect();
      await sendManagedCard('g/oc_chat1/omt_t1', { schema: '2.0', body: { elements: [] } }, 'request-1');
      const messages: IMMessageEvent[] = [];
      scope.events.on('message', event => messages.push(event));
      const controls = collectCardActions();
      const raw = { ...cardActionPayload({ operatorOpenId: 'ou_member', messageId: 'om_business' }),
        token: 'fixture-callback', action: { tag: 'checker', checked: false, value: { __cindy_managed_card: true } } };
      const receipt = await mocks.eventHandlers['card.action.trigger']!(raw);
      await settleImmediate();
      expect(receipt).toMatchObject({ toast: { type: 'success' } });
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ senderId: 'g/oc_chat1/omt_t1', speaker: { id: 'ou_member', isOwner: false } });
      expect(JSON.parse(messages[0]!.text).action).toEqual({ tag: 'checker', checked: false });
      expect(controls).toHaveLength(0);
      await mocks.eventHandlers['card.action.trigger']!(raw);
      await settleImmediate();
      expect(messages).toHaveLength(1);
      await wsClient.stop({ announceOffline: false });
    });
  });

  it('handles native form submissions with no button value after ACK', async () => {
    await connect();
    const id = 'a'.repeat(48);
    const legacy = collectCardActions();
    const received = vi.fn();
    feishuEvents.on('taskCard', received);
    try {
      const button = { ...cardActionPayload(), event_id: 'one', action: {
        name: 'cindy_form_' + id + '_3_2', tag: 'button', form_value: { note: '/reset' },
      } };
      expect(await mocks.eventHandlers['card.action.trigger']!(button)).toEqual({});
      expect(received).not.toHaveBeenCalled();
      await settleImmediate();
      expect(received).toHaveBeenCalledWith(expect.objectContaining({
        actorOpenId: OWNER, revision: 3, cardId: id, formButton: 2,
        chatId: 'oc_chat1', messageId: 'om_card1', fields: { note: '/reset' },
      }));
      expect(legacy).toEqual([]);
    } finally { feishuEvents.off('taskCard', received); }
  });
  it('normalizes group card senderId to the registered lane', async () => {
    mocks.resolveCardLane.mockReturnValue('g/oc_chat1/omt_t1');
    await connect();
    const events = collectCardActions();
    await mocks.eventHandlers['card.action.trigger']!(cardActionPayload());
    await settleImmediate();

    expect(mocks.resolveCardLane).toHaveBeenCalledWith('om_card1', 'oc_chat1');
    expect(events).toHaveLength(1);
    expect(events[0]!.senderId).toBe('g/oc_chat1/omt_t1');
    expect(events[0]!.buttonId).toBe('control:exit');
    expect(events[0]!.payload).toEqual({ botAppId: 'cli_card_test' });
  });

  it('keeps operator open_id when no lane is registered (p2p / owner DM cards)', async () => {
    await connect();
    const events = collectCardActions();
    await mocks.eventHandlers['card.action.trigger']!(cardActionPayload());
    await settleImmediate();

    expect(events).toHaveLength(1);
    expect(events[0]!.senderId).toBe(OWNER);
  });

  it('drops card actions from non-whitelisted operators', async () => {
    mocks.resolveCardLane.mockReturnValue('g/oc_chat1/omt_t1');
    await connect();
    const events = collectCardActions();
    await mocks.eventHandlers['card.action.trigger']!(
      cardActionPayload({ operatorOpenId: 'ou_stranger' }),
    );
    await settleImmediate();

    expect(events).toHaveLength(0);
  });
});
