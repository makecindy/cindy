import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMCardActionEvent, IMHost } from '../../types.js';

type Handler = (data: unknown) => Promise<unknown>;

const sdk = vi.hoisted(() => ({
  sockets: [] as Array<{ appId: string; onReady?: () => void; onError?: (error: Error) => void }>,
  dispatchers: [] as Array<Record<string, Handler>>,
  failing: new Set<string>(),
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  WSClient: class {
    constructor(private options: { appId: string; onReady?: () => void; onError?: (error: Error) => void }) {
      sdk.sockets.push(options);
    }
    start = async () => {
      if (sdk.failing.has(this.options.appId)) this.options.onError?.(new Error('refused'));
      else this.options.onReady?.();
    };
    close = () => {};
  },
  EventDispatcher: class {
    register(handlers: Record<string, Handler>) {
      sdk.dispatchers.push(handlers);
      return this;
    }
  },
  Client: class {
    tokenManager = { getTenantAccessToken: async () => '' };
    request = async () => ({});
  },
  LoggerLevel: { info: 'info' },
  Domain: { Feishu: 'feishu', Lark: 'lark' },
  CTenantAccessToken: 'token',
  defaultHttpInstance: {},
}));

import { loadFeishuSdk } from '../sdk.js';
import { createFeishuScope, runInScope, type FeishuScope } from '../moduleScope.js';
import * as wsClient from '../wsClient.js';
import * as outbound from '../outbound.js';
import { clearAndDisconnect, reconnectSavedCredentials, saveAndConnect } from '../ipc.js';

const OWNER = 'ou_owner';
const LANE = 'g/oc_chat/omt_topic';
const secrets = new Map<string, string>();
let scope: FeishuScope;
let events: IMCardActionEvent[];

const host = {
  secrets: {
    isAvailable: () => true,
    read: (key: string) => secrets.get(key) ?? null,
    write: (key: string, value: string) => (secrets.set(key, value), true),
    remove: (key: string) => void secrets.delete(key),
  },
  ipc: { handle: () => {}, broadcast: () => {}, throwIpcError: () => { throw new Error('ipc'); } },
} as unknown as IMHost;

const inScope = <T>(fn: () => T) => runInScope(scope, fn);
const connectAs = (appId: string, service: 'feishu' | 'lark' = 'feishu') =>
  inScope(() => saveAndConnect(appId, `${appId}-secret`, service, { replacementOwnerOpenId: OWNER }));
const reconnect = () => inScope(() => reconnectSavedCredentials());
const flush = () => new Promise((resolve) => setImmediate(resolve));
const latest = () => sdk.dispatchers.at(-1)!;

const cards = {
  question: { messageId: 'om_question', buttonId: 'aq:q:0:0:0' },
  topic: { messageId: 'om_lane', buttonId: 'control:exit' },
  direct: { messageId: 'om_direct', buttonId: 'control:exit' },
};
type Card = { messageId: string; buttonId: string };

const press = (card: Card, dispatcher = latest()) =>
  dispatcher['card.action.trigger']({
    operator: { open_id: OWNER },
    context: { open_message_id: card.messageId, open_chat_id: 'oc_chat' },
    action: { value: { id: card.buttonId } },
  });

async function click(card: Card, dispatcher = latest()) {
  const before = events.length;
  await press(card, dispatcher);
  await flush();
  return events.slice(before);
}

beforeAll(async () => {
  await loadFeishuSdk();
});
beforeEach(async () => {
  secrets.clear();
  sdk.sockets.length = 0;
  sdk.dispatchers.length = 0;
  sdk.failing.clear();
  events = [];
  scope = createFeishuScope({ host, shouldAnnounceLifecycle: () => false });
  scope.events.on('cardAction', (event: IMCardActionEvent) => events.push(event));
  await connectAs('cli_a');
  inScope(() => {
    outbound.registerQuestion(cards.question.messageId, OWNER);
    outbound.registerCardLane(LANE, cards.topic.messageId);
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await inScope(() => wsClient.stop({ announceOffline: false, discardPendingTopicLeases: true }));
});

describe('old Feishu cards after a reconnect of the same account', () => {
  it('keeps a question card answerable', async () => {
    await reconnect();
    expect(await click(cards.question)).toHaveLength(1);
  });

  it('keeps a question card answerable when the reconnect goes through the writable guard', async () => {
    await inScope(() => reconnectSavedCredentials(() => {}));
    expect(await click(cards.question)).toHaveLength(1);
  });

  it('keeps a topic card in its own lane', async () => {
    await reconnect();
    expect((await click(cards.topic)).map((event) => event.senderId)).toEqual([LANE]);
  });

  it('keeps a topic card in its own lane after the host paused and resumed the channel', async () => {
    await inScope(() => wsClient.stop({ announceOffline: false, reason: 'host-pause' }));
    await reconnect();
    expect((await click(cards.topic)).map((event) => event.senderId)).toEqual([LANE]);
  });

  it('does not accept a question card after the host paused and resumed the channel', async () => {
    await inScope(() => wsClient.stop({ announceOffline: false, reason: 'host-pause' }));
    await reconnect();
    expect(await click(cards.question)).toHaveLength(0);
  });

  it('keeps old cards after a new account fails to connect and the previous one returns', async () => {
    sdk.failing.add('cli_b');
    expect((await connectAs('cli_b')).verdict).toBe('error');
    await connectAs('cli_a');
    expect(await click(cards.question)).toHaveLength(1);
    expect((await click(cards.topic)).map((event) => event.senderId)).toEqual([LANE]);
  });
});

describe.each([
  ['another account connects', () => connectAs('cli_b')],
  ['the previous account returns after another one connected', async () => {
    await connectAs('cli_b');
    await connectAs('cli_a');
  }],
  ['the same app id connects on the other service and then returns', async () => {
    await connectAs('cli_a', 'lark');
    await connectAs('cli_a');
  }],
  ['credentials are cleared and the same account is saved again', async () => {
    await inScope(() => clearAndDisconnect());
    await connectAs('cli_a');
  }],
])('old Feishu cards once %s', (_name, replace) => {
  it('does not accept the old question card', async () => {
    await replace();
    expect(await click(cards.question)).toHaveLength(0);
  });

  it('does not deliver the old topic card anywhere', async () => {
    await replace();
    expect(await click(cards.topic)).toHaveLength(0);
  });

  it('still delivers a new direct-chat card', async () => {
    await replace();
    expect((await click(cards.direct)).map((event) => event.senderId)).toEqual([OWNER]);
  });
});

describe('Feishu statuses that say a pending question can come back', () => {
  async function lostStatuses(act: () => Promise<unknown>) {
    const statuses: Array<{ kind: string; resumeKey?: string }> = [];
    scope.events.on('imStatus', (status: { kind: string; resumeKey?: string }) => statuses.push(status));
    await act();
    return statuses.filter((status) => status.kind !== 'connecting' && status.kind !== 'connected');
  }
  const flags = (statuses: Array<{ resumeKey?: string }>) => statuses.map((status) => status.resumeKey !== undefined);
  const connectedKey = async (act: () => Promise<unknown>) => {
    let key: string | undefined;
    scope.events.on('imStatus', (status: { kind: string; resumeKey?: string }) => {
      if (status.kind === 'connected') key = status.resumeKey;
    });
    await act();
    return key;
  };

  it('marks a manual reconnect', async () => {
    expect(flags(await lostStatuses(reconnect))).toEqual([true]);
  });

  it('names the same account when it reconnects and another one on the other service', async () => {
    let lost: string | undefined;
    const again = await connectedKey(async () => { lost = (await lostStatuses(reconnect))[0]!.resumeKey; });
    expect(again).toBeDefined();
    expect(again).toBe(lost);
    expect(await connectedKey(() => connectAs('cli_a', 'lark'))).not.toBe(again);
  });

  it('does not mark a later error after a reconnect that never tore down', async () => {
    const write = host.secrets.write;
    host.secrets.write = () => false;
    try {
      const failed = await inScope(() => saveAndConnect('cli_b', 'secret', 'feishu', { assertWritable: () => {} }));
      expect(failed.verdict).toBe('error');
    } finally {
      host.secrets.write = write;
    }
    const statuses = await lostStatuses(async () => inScope(() => sdk.sockets.at(-1)!.onError!(new Error('refused'))));
    expect(flags(statuses)).toEqual([false]);
  });

  it('marks a replacement account that fails to connect', async () => {
    sdk.failing.add('cli_b');
    const statuses = await lostStatuses(() => connectAs('cli_b'));
    expect(statuses.map((status) => status.kind)).toContain('error');
    expect(flags(statuses)).not.toContain(false);
  });

  it('keeps naming the original account until something connects', async () => {
    sdk.failing.add('cli_b');
    const first = await lostStatuses(() => connectAs('cli_b'));
    const retried = await lostStatuses(reconnect);
    expect(first[0]!.resumeKey).toBeDefined();
    expect(new Set([...first, ...retried].map((status) => status.resumeKey))).toEqual(new Set([first[0]!.resumeKey]));
  });

  it('does not mark a socket error that happens after the reconnect has finished', async () => {
    await reconnect();
    const statuses = await lostStatuses(async () => inScope(() => sdk.sockets.at(-1)!.onError!(new Error('refused'))));
    expect(flags(statuses)).toEqual([false]);
  });

  it.each([
    ['the host pauses the channel', () => inScope(() => wsClient.stop({ announceOffline: false, reason: 'host-pause' }))],
    ['the credentials are cleared', () => inScope(() => clearAndDisconnect())],
    ['the socket fails on its own', async () => inScope(() => sdk.sockets.at(-1)!.onError!(new Error('refused')))],
  ])('does not mark anything when %s', async (_case, act) => {
    const statuses = await lostStatuses(act);
    expect(statuses.length).toBeGreaterThan(0);
    expect(flags(statuses)).not.toContain(true);
  });
});

describe('callbacks left over from the previous Feishu connection', () => {
  it.each(Object.entries(cards))('ignores a %s card callback arriving on the old connection', async (_kind, card) => {
    const old = latest();
    await reconnect();
    expect(await press(card, old)).toEqual({});
    await flush();
    expect(events).toHaveLength(0);
  });

  async function parseThenDispatch(card: Card, between: () => Promise<unknown>) {
    vi.useFakeTimers({ toFake: ['setImmediate'] });
    const parsed = press(card);
    await between();
    await parsed;
    inScope(() => vi.runAllTimers());
    return events.length;
  }

  it.each(Object.entries(cards))('delivers a %s card click dispatched on the connection that parsed it', async (_kind, card) => {
    expect(await parseThenDispatch(card, async () => {})).toBe(1);
  });

  it.each(Object.entries(cards))(
    'drops a %s card click parsed before the reconnect and dispatched after it',
    async (_kind, card) => {
      expect(await parseThenDispatch(card, reconnect)).toBe(0);
      expect(inScope(() => wsClient.getCurrentStatus())).toBe('connected');
    },
  );

  it('delivers a direct-chat click made on the new connection', async () => {
    await reconnect();
    expect(await click(cards.direct)).toHaveLength(1);
  });

  it('ignores a late error from the old socket', async () => {
    const old = sdk.sockets.at(-1)!;
    await reconnect();
    inScope(() => old.onError?.(new Error('late')));
    expect(inScope(() => wsClient.getCurrentStatus())).toBe('connected');
  });
});
