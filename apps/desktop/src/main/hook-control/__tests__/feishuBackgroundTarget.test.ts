import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduledFeishuChannel } from '../taskCards';

const mocks = vi.hoisted(() => ({
  owner: { client: { drizzle: {} } } as { client: { drizzle: unknown } } | null,
  boundaryPending: false,
  rows: [] as Array<Record<string, unknown>>,
  shadowed: false,
  scheduledChannel: undefined as ScheduledFeishuChannel | undefined,
  sendText: vi.fn(),
  assertCurrent: vi.fn(),
}));

vi.mock('../../appSessionState.js', () => ({
  isAppSessionBoundaryPending: () => mocks.boundaryPending,
}));
vi.mock('../../companion-cloud/homes.js', () => ({
  isCompanionShadowed: () => mocks.shadowed,
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => mocks.owner,
}));
vi.mock('../taskCards.js', () => ({
  scheduledOfficialChannel: vi.fn(() => mocks.scheduledChannel),
}));

import { resolveOfficialFeishuBackgroundTarget } from '../feishuBackgroundTarget';
import { scheduledOfficialChannel } from '../taskCards';

const CONNECTION = 'slack:acct:feishu';
const EXTERNAL_KEY = 'feishu:topic:cli_app:oc_chat:om_root:ou_owner:g1';

function createMockDb() {
  const chain = {
    from: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    limit: async () => mocks.rows,
  };
  return { select: () => chain };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.boundaryPending = false;
  mocks.shadowed = false;
  mocks.rows = [{
    dir: '/workspace/bot',
    status: 'active',
    botId: 'bot-1',
    routeKey: 'im:feishu:official:' + 'a'.repeat(64),
    linkedAt: 100,
    profile: 'active',
    personal: null,
  }];
  mocks.owner = { client: { drizzle: createMockDb() } };
  mocks.assertCurrent.mockImplementation(() => {});
  mocks.sendText.mockImplementation(async (_text: string, _key: string, check: () => Promise<void>) => {
    await check();
  });
  mocks.scheduledChannel = {
    connectionId: CONNECTION,
    route: {
      channel: 'official',
      scopeId: 'cli_app',
      respondent: 'ou_owner',
      bindingId: 'b1',
      conversation: EXTERNAL_KEY,
      group: true,
      companion: 'bot-1',
    },
    assertCurrent: mocks.assertCurrent,
    caller: vi.fn() as unknown as ScheduledFeishuChannel['caller'],
    sendText: mocks.sendText,
  };
});

describe('resolveOfficialFeishuBackgroundTarget', () => {
  it('resolves an active official Feishu companion lane and re-verifies before sending', async () => {
    const target = await resolveOfficialFeishuBackgroundTarget(
      CONNECTION,
      EXTERNAL_KEY,
      'session-1',
      '/workspace/bot',
    );
    expect(target).not.toBeNull();
    expect(scheduledOfficialChannel).toHaveBeenCalledWith('session-1', '/workspace/bot', {
      botId: 'bot-1',
      routeKey: 'im:feishu:official:' + 'a'.repeat(64),
    });

    await target!.send('任务已完成', 'idem-1');
    expect(mocks.sendText).toHaveBeenCalledExactlyOnceWith('任务已完成', 'idem-1', expect.any(Function));
    expect(mocks.assertCurrent).toHaveBeenCalledTimes(2);
  });

  it('returns null when session is inactive, shadowed, bound to personal Feishu, or mismatched', async () => {
    mocks.rows = [{ ...mocks.rows[0]!, status: 'archived' }];
    expect(await resolveOfficialFeishuBackgroundTarget(CONNECTION, EXTERNAL_KEY, 'session-1', '/workspace/bot')).toBeNull();

    mocks.rows = [{ ...mocks.rows[0]!, status: 'active', personal: 'cli_personal' }];
    expect(await resolveOfficialFeishuBackgroundTarget(CONNECTION, EXTERNAL_KEY, 'session-1', '/workspace/bot')).toBeNull();

    mocks.rows = [{ ...mocks.rows[0]!, personal: null }];
    mocks.shadowed = true;
    expect(await resolveOfficialFeishuBackgroundTarget(CONNECTION, EXTERNAL_KEY, 'session-1', '/workspace/bot')).toBeNull();

    mocks.shadowed = false;
    expect(await resolveOfficialFeishuBackgroundTarget(CONNECTION, EXTERNAL_KEY, 'session-1', '/other/dir')).toBeNull();

    expect(await resolveOfficialFeishuBackgroundTarget(CONNECTION, 'feishu:dm:cli_app:ou_other:g1', 'session-1', '/workspace/bot')).toBeNull();

    mocks.assertCurrent.mockImplementationOnce(() => { throw new Error('CARD_CONNECTION_UNAVAILABLE'); });
    expect(await resolveOfficialFeishuBackgroundTarget(CONNECTION, EXTERNAL_KEY, 'session-1', '/workspace/bot')).toBeNull();
  });

  it('refuses the copy of a conversation kept under an earlier account id, so a result is sent once', async () => {
    const resolve = (connectionId: string) =>
      resolveOfficialFeishuBackgroundTarget(connectionId, EXTERNAL_KEY, 'session-1', '/workspace/bot');
    expect(await resolve('slack:earlier-acct:feishu')).toBeNull();
    expect(await resolve(CONNECTION)).not.toBeNull();
  });

  it('aborts chunk delivery if the account or session link changes before send', async () => {
    const target = await resolveOfficialFeishuBackgroundTarget(CONNECTION, EXTERNAL_KEY, 'session-1', '/workspace/bot');
    expect(target).not.toBeNull();

    mocks.rows = [{ ...mocks.rows[0]!, linkedAt: 200 }];
    await expect(target!.send('late result', 'idem-2')).rejects.toThrow('CARD_ROUTE_CHANGED');

    mocks.owner = { client: { drizzle: createMockDb() } };
    await expect(target!.send('late result', 'idem-3')).rejects.toThrow('CARD_ACCOUNT_CHANGED');
  });
});
