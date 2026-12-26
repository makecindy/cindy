import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TencentIlinkTransport } from '@cindy/wechat-ilink';

import type { DbClient } from '../../../localDb/client/DbClient';
import { WechatIM } from '../WechatIM';
import { deps, fakeDb, host } from './wechatFixtures';

beforeEach(() => vi.useFakeTimers({ now: 0 }));
afterEach(() => vi.useRealTimers());

function setup(status: number) {
  const credentials = {
    bindingEpoch: 'epoch', botToken: 'test-token', ilinkBotId: 'wechat-bot',
    userId: 'owner', baseUrl: 'https://ilinkai.weixin.qq.com', boundAt: 1,
  };
  const polls: Array<{ at: number; cursor: string }> = [];
  const commits: Array<{ expectedCursor: string; nextCursor: string; messages: Array<{ platformMessageId: string }> }> = [];
  let limited = true;
  const transport = new TencentIlinkTransport({
    baseUrl: credentials.baseUrl,
    token: credentials.botToken,
    botAgent: 'Cindy/test',
    fetch: async (input, init) => {
      if (!String(input).endsWith('/getupdates')) return Response.json({ ret: 0 });
      const cursor = JSON.parse(String(init?.body)).get_updates_buf as string;
      polls.push({ at: Date.now(), cursor });
      if (limited) return new Response(null, { status });
      if (cursor === 'saved') {
        return Response.json({
          ret: 0,
          get_updates_buf: 'next',
          msgs: [{
            message_id: 1, from_user_id: 'owner', to_user_id: 'wechat-bot', context_token: 'context',
            create_time_ms: 1, item_list: [{ type: 1, text_item: { text: 'sent while limited' } }],
          }],
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    },
  });
  const im = new WechatIM(deps({
    host: host({
      secretRead: (name) => name === 'wechat_data_key_v1'
        ? Buffer.alloc(32, 3).toString('base64')
        : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null,
    }),
    getDbClient: () => fakeDb({
      queryOne: vi.fn(async (sql: string) => sql.includes('FROM wechat_sync_state')
        ? { bindingEpoch: 'epoch', cursor: 'saved' }
        : sql.includes('COUNT(*)') ? { count: 0 } : undefined) as DbClient['queryOne'],
      query: vi.fn(async () => []),
      tx: vi.fn(async (name: string, args: never) => {
        if (name !== 'wechatCommitPollBatch') return null;
        commits.push(args);
        return { committed: true, insertedTaskIds: [], rejectedTaskIds: [] };
      }) as DbClient['tx'],
    }),
    createTransport: () => transport,
    now: () => Date.now(),
  }));
  im.attachTurnRuntime({
    publishExpiry: vi.fn(),
    repo: { findActiveSession: () => ({ id: 'session-1' }) },
    runner: { stopActiveTurn: vi.fn() },
  } as never);
  return { im, polls, commits, recover: () => { limited = false; } };
}

it.each([408, 429])('keeps receiving through an hour of HTTP %i and resumes from the saved position', async (status) => {
  const { im, polls, commits, recover } = setup(status);
  try {
    await im.init();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(im.getState()).toMatchObject({ phase: 'reconnecting', errorCode: 'http_error' });
    const gaps = polls.slice(1).map((poll, index) => poll.at - polls[index]!.at);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(36_000);
    expect(Math.min(...gaps.slice(4))).toBeGreaterThanOrEqual(24_000);
    expect(polls.length).toBeLessThanOrEqual(155);
    expect(new Set(polls.map((poll) => poll.cursor))).toEqual(new Set(['saved']));
    expect(commits).toEqual([]);

    recover();
    for (let second = 0; second < 40 && polls.at(-1)!.cursor === 'saved'; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(im.getState().phase).toBe('connected');
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({ expectedCursor: 'saved', nextCursor: 'next' });
    expect(commits[0]!.messages.map((message) => message.platformMessageId)).toEqual(['message:1']);
    expect(polls.at(-1)!.cursor).toBe('next');
  } finally {
    await im.dispose();
  }
});

it('stops at once while waiting to receive again', async () => {
  const { im, polls } = setup(429);
  await im.init();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(im.getState().phase).toBe('reconnecting');
  const stoppedAt = Date.now();
  const count = polls.length;
  await im.dispose();
  expect(Date.now()).toBe(stoppedAt);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(polls).toHaveLength(count);
  expect(im.getState().phase).toBe('disconnected');
});
