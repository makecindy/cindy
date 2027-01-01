import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelIM, IMMessageEvent } from '@cindy/im';

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../../../logger', async importOriginal => ({
  ...await importOriginal<typeof import('../../../logger')>(),
  createLogger: () => logger,
}));
vi.mock('../slashCommands', () => ({ looksLikeSlashCommand: (text: string) => text.startsWith('/') }));

import { HELD_LOGINS, holdLogin, unavailable } from '../../../maker-host/__tests__/heldLoginFixture';
import { activateImAccountBoundary } from '../../accountBoundary';
import { createMessageHandler } from '../messageHandler';
import type { ImSlashHandlers } from '../slashCommands';
import type { ImTurnRunner } from '../turnRunner';
import type { ImChannelAdapter } from '../types';
import { ui } from './threadUiFixture';

let sequence = 0;
function message(channelName: string, overrides: Partial<IMMessageEvent> = {}): IMMessageEvent {
  return {
    channelName, senderId: 'U1', chatId: 'C1', contextId: 'bot', messageId: `message-${++sequence}`,
    text: 'hello', attachments: [], unsupported: [], ...overrides,
  };
}

function connect(channel: string, runTurn: () => Promise<unknown>, ambientTurnGate?: () => Promise<'proceed' | 'skip'>) {
  let deliver!: (event: IMMessageEvent) => unknown;
  const im = {
    onMessage: (handler: typeof deliver) => { deliver = handler; return () => undefined; },
    sendMarkdownText: vi.fn(async () => undefined),
    sendText: vi.fn(async () => undefined),
  } as unknown as ChannelIM;
  createMessageHandler(
    { channel, im, output: { kind: 'text', im }, ui, threadScoped: false, ambientTurnGate } as unknown as ImChannelAdapter,
    { handleSlashCommand: vi.fn(async () => true) } as unknown as ImSlashHandlers,
    { runAgentTurn: runTurn, dispatchAgentTurn: runTurn } as unknown as ImTurnRunner,
  )(im);
  return { deliver: (event: IMMessageEvent) => deliver(event) };
}

beforeEach(() => activateImAccountBoundary());

describe.each(['feishu', 'dingtalk', 'telegram', 'discord', 'wecom', 'imessage'])('a %s message', channel => {
  it.each(HELD_LOGINS)('renews once before the turn starts while %s', async (_state, respond) => {
    const login = await holdLogin(respond);
    const renewals = vi.fn<(count: number) => void>();
    const { deliver } = connect(channel, async () => renewals(await login.renewalsSince()));
    await deliver(message(channel));
    expect(renewals).toHaveBeenCalledExactlyOnceWith(1);
  });
});

it('counts one message once however often a busy task puts it back', async () => {
  const login = await holdLogin(unavailable);
  const renewals: number[] = [];
  const { deliver } = connect('telegram', async () => {
    renewals.push(await login.renewalsSince());
    return { kind: 'busy' };
  });
  const event = message('telegram', { delivery: { accept: vi.fn(), defer: vi.fn(), awaitPersistence: vi.fn() } as unknown as IMMessageEvent['delivery'] });
  await deliver(event);
  await deliver(event);
  await deliver(event);
  expect(renewals).toEqual([1, 1, 1]);
});

it('ignores group chatter the assistant decides not to answer', async () => {
  const login = await holdLogin(unavailable);
  const run = vi.fn(async () => undefined);
  const { deliver } = connect('telegram', run, async () => 'skip');
  await deliver(message('telegram', { ambient: true }));
  expect(run).not.toHaveBeenCalled();
  expect(await login.renewalsSince()).toBe(0);
});
