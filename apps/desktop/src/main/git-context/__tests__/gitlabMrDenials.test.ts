import { describe, expect, it, vi } from 'vitest';
import { PR_STATUS_REFRESH_INTERVAL_MS } from '@cindy/maker-shared';
import { fetchGitlabMrStatus } from '../gitlabPrSummary';
import { PrStatusService, type PrStatusQuery } from '../prStatusService';

const HOUR = 60 * 60_000;
const denied: PrStatusQuery = {
  provider: 'gitlab', host: 'git.example.com', owner: 'group', repo: 'project', prNumber: 7,
};
const readable: PrStatusQuery = { ...denied, prNumber: 8 };
const permissionDenied = () => Response.json({ message: '403 Forbidden' }, { status: 403 });
const merged = (iid: number) =>
  Response.json({ iid, title: 'Fix', state: 'merged', source_branch: 'feature' });

function setup(respond: (iid: number) => Response) {
  const state = { now: 0, token: 'first', scope: 'account-a', respond };
  const requests: Array<{ iid: number; at: number }> = [];
  const service = new PrStatusService({
    readToken: async () => ({ ok: true, token: 'github' }),
    fetchPr: vi.fn(),
    readGitlabToken: async () => ({ ok: true, token: state.token }),
    fetchGitlab: (token, query, _signal, authHeader) =>
      fetchGitlabMrStatus(token, query, async (input) => {
        const url = String(input);
        if (url.endsWith('/api/graphql')) return new Response(null, { status: 404 });
        const iid = Number(url.split('/').at(-1));
        requests.push({ iid, at: state.now });
        return state.respond(iid);
      }, authHeader),
    scope: async () => state.scope,
    now: () => state.now,
  });
  const poll = async (durationMs: number, queries = [denied]) => {
    const end = state.now + durationMs;
    while (state.now < end) {
      await service.getStatuses(queries);
      await new Promise(resolve => setImmediate(resolve));
      state.now += PR_STATUS_REFRESH_INTERVAL_MS;
    }
  };
  const count = (query = denied) => requests.filter(({ iid }) => iid === query.prNumber).length;
  return { state, service, requests, poll, count };
}

describe('GitLab MR permission denials', () => {
  it('lengthens the wait for a denied MR up to 30 minutes while a readable MR in the project keeps its cadence', async () => {
    const { requests, poll, count } = setup(iid => (iid === denied.prNumber ? permissionDenied() : Response.json({
      iid, title: 'Open', state: 'opened', source_branch: 'feature',
    })));
    await poll(HOUR, [denied, readable]);
    expect({ denied: count(), readable: count(readable) }).toEqual({ denied: 7, readable: 40 });
    await poll(8 * HOUR, [denied, readable]);
    const times = requests.filter(({ iid }) => iid === denied.prNumber).map(({ at }) => at);
    const gaps = times.slice(1).map((at, index) => at - times[index]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(30 * 60_000 + PR_STATUS_REFRESH_INTERVAL_MS);
    expect(gaps.at(-1)).toBeGreaterThanOrEqual(30 * 60_000);
  });

  it('answers a waiting MR exactly like the refused request', async () => {
    const { state, service, poll, count } = setup(permissionDenied);
    const refused = await service.getStatuses([denied]);
    await poll(HOUR);
    const before = count();
    state.now += 40_000;
    expect(await service.getStatuses([denied])).toEqual(refused);
    expect(await service.getStatuses([denied], { waitForFresh: true })).toEqual(refused);
    expect(count()).toBe(before);
  });

  it.each([
    ['manual refresh', { refresh: true }, () => {}],
    ['explicit verification', { retryDenied: true, waitForFresh: true }, () => {}],
    ['another credential', {}, ({ state }: ReturnType<typeof setup>) => { state.token = 'second'; }],
    ['another account', {}, ({ state }: ReturnType<typeof setup>) => { state.scope = 'account-b'; }],
    ['a reconnected account', {}, ({ service }: ReturnType<typeof setup>) => service.invalidate()],
  ] as const)('reads at once after %s and returns to the normal cadence on success', async (_name, options, change) => {
    const context = setup(permissionDenied);
    const { state, service, poll, count } = context;
    await poll(HOUR);
    state.now += 40_000;
    const before = count();
    await service.getStatuses([denied]);
    expect(count()).toBe(before);
    state.now += 40_000;
    state.respond = merged;
    change(context);
    expect(await service.getStatuses([denied], options)).toMatchObject([{ ok: true, status: 'merged' }]);
    expect(count()).toBe(before + 1);
    state.respond = permissionDenied;
    await service.getStatuses([denied], { refresh: true });
    state.now += PR_STATUS_REFRESH_INTERVAL_MS;
    await service.getStatuses([denied], { refresh: true });
    expect(count()).toBe(before + 3);
  });

  it('verifies an added MR right after a poll was withheld', async () => {
    const { state, service, count } = setup(permissionDenied);
    for (const at of [0, 90_000, 180_000]) {
      state.now = at;
      await service.getStatuses([denied]);
    }
    state.respond = merged;
    state.now = 270_000;
    expect(await service.getStatuses([denied])).toMatchObject([{ ok: false }]);
    expect(count()).toBe(3);
    state.now = 271_000;
    expect(await service.getStatuses([denied], { retryDenied: true, waitForFresh: true }))
      .toMatchObject([{ ok: true }]);
    expect(count()).toBe(4);
  });

  it('never lets a manual refresh join a withheld read', async () => {
    for (let microtasks = 0; microtasks <= 24; microtasks += 1) {
      const { state, service, poll, count } = setup(permissionDenied);
      await poll(HOUR);
      state.now += 40_000;
      const before = count();
      state.respond = merged;
      const polling = service.getStatuses([denied]);
      for (let tick = 0; tick < microtasks; tick += 1) await Promise.resolve();
      expect(await service.getStatuses([denied], { refresh: true })).toMatchObject([{ ok: true }]);
      await polling;
      expect(count()).toBe(before + 1);
    }
  });

  it('starts over after a successful read', async () => {
    const { state, service, poll, count } = setup(permissionDenied);
    await poll(HOUR);
    state.now += HOUR;
    state.respond = iid => Response.json({ iid, title: 'Open', state: 'opened', source_branch: 'feature' });
    await service.getStatuses([denied]);
    state.now += 24 * HOUR;
    state.respond = permissionDenied;
    const before = count();
    await poll(HOUR);
    expect(count() - before).toBe(7);
  });

  it.each([
    ['a rate limit', 1, () => new Response('Retry later', { status: 429, headers: { 'retry-after': '60' } })],
    ['a refusal with Retry-After', 0, () => Response.json({ message: '403 Forbidden' }, { status: 403, headers: { 'retry-after': '60' } })],
    ['an address ban', 0, () => new Response('Forbidden\n', { status: 403, headers: { 'content-type': 'text/plain' } })],
    ['a refusal for another reason', 0, () => Response.json({ message: '403 Forbidden - Your account has been blocked' }, { status: 403 })],
    ['a missing token scope', 0, () => Response.json({ error: 'insufficient_scope' }, { status: 403 })],
    ['an unreadable refusal', 0, () => new Response('{', { status: 403, headers: { 'content-type': 'application/json' } })],
  ])('keeps the existing cadence for %s', async (_name, requestsWithin30Seconds, respond) => {
    const { state, service, poll, count } = setup(respond);
    await poll(HOUR);
    expect(count()).toBe(40);
    await service.getStatuses([denied]);
    state.now += 29_000;
    await service.getStatuses([denied]);
    expect(count()).toBe(41 + requestsWithin30Seconds);
    state.now += 2_000;
    await service.getStatuses([denied]);
    expect(count()).toBe(42 + requestsWithin30Seconds);
  });

  it('keeps the GitHub cadence for a refused pull request', async () => {
    let now = 0;
    const fetchPr = vi.fn(async () => { throw Object.assign(new Error('refused'), { status: 403 }); });
    const service = new PrStatusService({
      readToken: async () => ({ ok: true, token: 'github' }), fetchPr, now: () => now,
    });
    for (; now < HOUR; now += PR_STATUS_REFRESH_INTERVAL_MS) {
      await service.getStatuses([{ owner: 'makecindy', repo: 'cindy', prNumber: 7 }]);
    }
    expect(fetchPr).toHaveBeenCalledTimes(40);
  });

  it('forgets the oldest refused MR beyond 200', async () => {
    const { state, service, poll, count } = setup(permissionDenied);
    const readOthers = async (from: number, to: number) => {
      for (let prNumber = from; prNumber < to; prNumber += 1) {
        await service.getStatuses([{ ...denied, prNumber }]);
      }
    };
    await poll(HOUR);
    state.now += 40_000;
    const before = count();
    await readOthers(1_000, 1_199);
    await service.getStatuses([denied]);
    expect(count()).toBe(before);
    await readOthers(1_199, 1_200);
    await service.getStatuses([denied]);
    expect(count()).toBe(before + 1);
  });
});
