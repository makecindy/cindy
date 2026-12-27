import { describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost';
import {
  isLiveScreenFrameUrl,
  LIVE_SCREEN_LIST_FAILURE_BACKOFF_BASE_MS,
  LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS,
  LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD,
  LiveScreenHost,
  parseLiveScreenDescriptor,
  type LiveScreenHostDeps,
} from '../liveScreenHost';

const ghost = (id: string, manifest: Record<string, unknown>, enabled = true) =>
  ({
    dir: `/plugins/${id}`,
    enabled,
    manifest: { id, name: `${id} name`, ...manifest },
  }) as unknown as InstalledGhost;

function host(plugins: InstalledGhost[], reply: (method: string, params: unknown) => unknown) {
  const request = vi.fn(async (_instance: string, method: string, params: unknown) => ({
    ok: true as const,
    result: reply(method, params),
  }));
  return {
    request,
    host: new LiveScreenHost({ plugins: () => plugins, request, locale: () => 'zh-CN' }),
  };
}

describe('live screen host', () => {
  it('asks only enabled plugins that declare both liveScreen and node, and keeps valid screens', async () => {
    const node = { entry: 'worker.cjs', protocol: 'json-rpc-stdio' };
    const { host: h, request } = host(
      [
        ghost('sim', { liveScreen: true, node }),
        ghost('nonode', { liveScreen: true }),
        ghost('undeclared', { node }),
        ghost('off', { liveScreen: true, node }, false),
      ],
      () => ({
        ok: true,
        screens: [
          {
            id: 'UDID-1',
            name: 'iPhone',
            platform: 'ios',
            state: 'running',
            taskIds: ['task-1', 'bad id!', 'task-1'],
          },
          { id: 'UDID-1', name: 'duplicate', platform: 'ios', state: 'running' },
          { id: 'x y', name: 'bad id', platform: 'ios', state: 'running' },
          { id: 'W', name: 'watch', platform: 'watchos', state: 'running' },
          { id: 'A', name: 'Pixel', platform: 'android', state: 'off' },
        ],
      }),
    );
    expect(await h.list()).toEqual([
      {
        plugin: 'sim',
        pluginIdentity: 'sim',
        pluginName: 'sim name',
        id: 'UDID-1',
        name: 'iPhone',
        platform: 'ios',
        state: 'running',
        taskIds: ['task-1'],
      },
      {
        plugin: 'sim',
        pluginIdentity: 'sim',
        pluginName: 'sim name',
        id: 'A',
        name: 'Pixel',
        platform: 'android',
        state: 'off',
        taskIds: [],
      },
    ]);
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      'sim', 'liveScreen.list', { _locale: 'zh-CN' }, 5000, { recordActivity: false },
    );
  });

  it('leaves out a plugin whose list fails instead of failing every screen', async () => {
    const node = { entry: 'worker.cjs', protocol: 'json-rpc-stdio' };
    const request = vi.fn(async (instance: string) =>
      instance === 'broken'
        ? { ok: false as const, errorCode: 'TIMEOUT' as const, message: 'slow' }
        : {
            ok: true as const,
            result: {
              ok: true,
              screens: [{ id: '1', name: 'n', platform: 'tvos', state: 'running' }],
            },
          },
    );
    const h = new LiveScreenHost({
      plugins: () => [
        ghost('broken', { liveScreen: true, node }),
        ghost('sim', { liveScreen: true, node }),
      ],
      request,
      locale: () => 'en',
    });
    expect((await h.list()).map((s) => s.plugin)).toEqual(['sim']);
  });

  it('opens only a loopback frame stream with a valid descriptor and maps refusals to stable codes', async () => {
    const node = { entry: 'worker.cjs', protocol: 'json-rpc-stdio' };
    let result: unknown;
    const { host: h } = host([ghost('sim', { liveScreen: true, node })], () => result);
    const screen = {
      platform: 'ios',
      width: 1179,
      height: 2556,
      cornerRadius: 0.9,
      maxTouches: 99,
      keyboard: true,
      buttons: [
        { id: 'home', icon: 'home', label: '主屏幕' },
        { id: 'home', icon: 'home', label: 'duplicate' },
        { id: 'BAD', icon: 'home', label: 'x' },
        { id: 'x', icon: 'rocket', label: 'x' },
      ],
    };
    result = { ok: true, url: 'http://127.0.0.1:41234/live-screen/abc', screen };
    expect(await h.open('sim', 'UDID-1')).toEqual({
      url: 'http://127.0.0.1:41234/live-screen/abc',
      screen: {
        ...screen,
        cornerRadius: 0.5,
        maxTouches: 10,
        buttons: [{ id: 'home', icon: 'home', label: '主屏幕' }],
      },
    });
    for (const url of [
      'http://localhost:41234/x',
      'https://127.0.0.1:41234/x',
      'http://127.0.0.1/x',
      'http://a:b@127.0.0.1:41234/x',
      'http://10.0.0.2:41234/x',
    ]) {
      result = { ok: true, url, screen };
      await expect(h.open('sim', 'UDID-1')).rejects.toThrow('DESKTOP_SCREEN_FAILED');
    }
    result = { ok: false, errorCode: 'NOT_RUNNING', message: 'off' };
    await expect(h.open('sim', 'UDID-1')).rejects.toThrow('DESKTOP_SCREEN_NOT_RUNNING');
    result = { ok: false, errorCode: 'SOMETHING_ELSE' };
    await expect(h.open('sim', 'UDID-1')).rejects.toThrow('DESKTOP_SCREEN_FAILED');
    await expect(h.open('other', 'UDID-1')).rejects.toThrow('DESKTOP_SCREEN_UNAVAILABLE');
  });

  it('validates descriptors and frame URLs on their own', () => {
    expect(parseLiveScreenDescriptor({ platform: 'ios', width: 8, height: 100 })).toBeNull();
    expect(
      parseLiveScreenDescriptor({ platform: 'android', width: 1080, height: 2400 }),
    ).toMatchObject({
      cornerRadius: 0,
      maxTouches: 0,
      keyboard: false,
      buttons: [],
    });
    expect(isLiveScreenFrameUrl('http://127.0.0.1:65535/a')).toBe(true);
    expect(isLiveScreenFrameUrl('http://127.0.0.1:80/a')).toBe(false);
    expect(isLiveScreenFrameUrl('http://127.0.0.1:41234/a#x')).toBe(false);
  });
});

it('attests stamped logical identity while retaining the original routing key', async () => {
  const stamped = {
    ...ghost('helper', {
      liveScreen: true,
      node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' },
    }),
    namespace: 'acme',
    instanceKey: 'helper',
  } as InstalledGhost;
  const { host: h } = host([stamped], () => ({
    ok: true,
    screens: [
      {
        id: 'phone',
        name: 'Phone',
        platform: 'ios',
        state: 'running',
        taskIds: [],
        pluginIdentity: 'helper',
      },
    ],
  }));
  expect(await h.list()).toMatchObject([{ plugin: 'helper', pluginIdentity: '_ns__acme__helper' }]);
});

it('pins each device operation to its expected installed source, including after namespace changes', async () => {
  const stamped = {
    ...ghost('helper', {
      liveScreen: true,
      node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' },
    }),
    namespace: 'acme',
    instanceKey: 'helper',
  } as InstalledGhost;
  const { host: h, request } = host([stamped], () => ({ ok: true }));
  const actions = (identity: string) => [
    () => h.open('helper', 'phone', identity),
    () => h.input('helper', 'phone', [], identity),
    () => h.control('helper', 'phone', {}, identity),
    () => h.close('helper', 'phone', identity),
  ];
  for (const action of actions('helper'))
    await expect(action()).rejects.toThrow('DESKTOP_SCREEN_UNAVAILABLE');
  expect(request).not.toHaveBeenCalled();
  await expect(h.input('helper', 'phone', [], '_ns__acme__helper')).resolves.toBeUndefined();
  const called = request.mock.calls.length;
  stamped.namespace = 'other';
  for (const action of actions('_ns__acme__helper'))
    await expect(action()).rejects.toThrow('DESKTOP_SCREEN_UNAVAILABLE');
  expect(request).toHaveBeenCalledTimes(called);
});

describe('live screen list single-flight and failure backoff', () => {
  const node = { entry: 'worker.cjs', protocol: 'json-rpc-stdio' };

  const okScreens = (id = 'UDID-1') => ({
    ok: true as const,
    result: {
      ok: true,
      screens: [{ id, name: 'Phone', platform: 'ios', state: 'running' }],
    },
  });

  it('coalesces concurrent list calls per plugin into a single in-flight RPC', async () => {
    let resolvePending: ((value: ReturnType<typeof okScreens>) => void) | null = null;
    const request = vi.fn(
      () =>
        new Promise<ReturnType<typeof okScreens>>((resolve) => {
          resolvePending = resolve;
        }),
    );
    const h = new LiveScreenHost({
      plugins: () => [ghost('sim', { liveScreen: true, node })],
      request,
      locale: () => 'en',
    });
    const first = h.list();
    const second = h.list();
    expect(request).toHaveBeenCalledTimes(1);
    resolvePending!(okScreens('A'));
    const [a, b] = await Promise.all([first, second]);
    expect(a.map((s) => s.id)).toEqual(['A']);
    expect(b.map((s) => s.id)).toEqual(['A']);
  });

  it('applies bounded exponential backoff on repeated non-timeout failures and resets on success or backward clock jump', async () => {
    let nowMs = 1_000_000;
    let mode: 'fail' | 'ok' = 'fail';
    const warn = vi.fn();
    const request = vi.fn(async () =>
      mode === 'fail'
        ? { ok: true as const, result: { ok: false, errorCode: 'DISABLED' } }
        : okScreens(),
    );
    const h = new LiveScreenHost({
      plugins: () => [ghost('sim', { liveScreen: true, node })],
      request,
      locale: () => 'en',
      now: () => nowMs,
      warn,
    });

    const expectedBackoffs = [
      LIVE_SCREEN_LIST_FAILURE_BACKOFF_BASE_MS,
      LIVE_SCREEN_LIST_FAILURE_BACKOFF_BASE_MS * 2,
      LIVE_SCREEN_LIST_FAILURE_BACKOFF_BASE_MS * 4,
      LIVE_SCREEN_LIST_FAILURE_BACKOFF_BASE_MS * 8,
      LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS,
      LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS,
    ];
    for (let i = 0; i < expectedBackoffs.length; i += 1) {
      expect(await h.list()).toEqual([]);
      expect(request).toHaveBeenCalledTimes(i + 1);
      expect(warn).toHaveBeenLastCalledWith(
        'liveScreen.list failed; backing off plugin',
        expect.objectContaining({
          plugin: 'sim',
          errorCode: 'DESKTOP_SCREEN_DISABLED',
          failures: i + 1,
          consecutiveTimeouts: 0,
          backoffMs: expectedBackoffs[i],
        }),
      );
      nowMs += expectedBackoffs[i] - 1;
      expect(await h.list()).toEqual([]);
      expect(request).toHaveBeenCalledTimes(i + 1);
      if (i < expectedBackoffs.length - 1) {
        nowMs += 1;
      }
    }

    nowMs -= expectedBackoffs[expectedBackoffs.length - 1] + 5_000;
    mode = 'ok';
    expect((await h.list()).map((s) => s.id)).toEqual(['UDID-1']);
    expect(request).toHaveBeenCalledTimes(expectedBackoffs.length + 1);

    expect((await h.list()).map((s) => s.id)).toEqual(['UDID-1']);
    expect(request).toHaveBeenCalledTimes(expectedBackoffs.length + 2);
  });

  it('slows a plugin to one retry per maximum backoff after consecutive timeouts while keeping healthy plugins active', async () => {
    let nowMs = 50_000;
    const warn = vi.fn();
    const request = vi.fn(async (instance: string) =>
      instance === 'stuck'
        ? { ok: false as const, errorCode: 'TIMEOUT' as const, message: 'slow' }
        : okScreens('HEALTHY'),
    );
    const h = new LiveScreenHost({
      plugins: () => [
        ghost('stuck', { liveScreen: true, node }),
        ghost('healthy', { liveScreen: true, node }),
      ],
      request,
      locale: () => 'en',
      now: () => nowMs,
      warn,
    });

    for (let attempt = 1; attempt <= LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD; attempt += 1) {
      const screens = await h.list();
      expect(screens.map((s) => s.id)).toEqual(['HEALTHY']);
      if (attempt < LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD) {
        nowMs += LIVE_SCREEN_LIST_FAILURE_BACKOFF_BASE_MS * 2 ** (attempt - 1);
      }
    }
    const stuckCalls = () => request.mock.calls.filter(([id]) => id === 'stuck').length;
    expect(stuckCalls()).toBe(LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD);
    expect(warn).toHaveBeenLastCalledWith(
      'liveScreen.list keeps timing out; retrying slowly',
      expect.objectContaining({
        plugin: 'stuck',
        errorCode: 'DESKTOP_SCREEN_TIMEOUT',
        consecutiveTimeouts: LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD,
        backoffMs: LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS,
      }),
    );
    const warnings = warn.mock.calls.length;

    const pollMs = 15_000;
    const polls = (60 * 60 * 1_000) / pollMs;
    for (let i = 0; i < polls; i += 1) {
      nowMs += pollMs;
      expect((await h.list()).map((s) => s.id)).toEqual(['HEALTHY']);
    }
    expect(stuckCalls()).toBe(LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD + 12);
    expect(warn).toHaveBeenCalledTimes(warnings);
  });

  it('resets consecutive timeout streak when a non-timeout failure occurs between timeouts', async () => {
    let nowMs = 10_000;
    const responses: Array<
      { ok: false; errorCode: 'TIMEOUT'; message: string } | { ok: true; result: { ok: false } }
    > = [
      { ok: false, errorCode: 'TIMEOUT', message: 'slow' },
      { ok: false, errorCode: 'TIMEOUT', message: 'slow' },
      { ok: true, result: { ok: false } },
      { ok: false, errorCode: 'TIMEOUT', message: 'slow' },
    ];
    let index = 0;
    const request = vi.fn(async () => responses[Math.min(index++, responses.length - 1)]);
    const h = new LiveScreenHost({
      plugins: () => [ghost('flaky', { liveScreen: true, node })],
      request,
      locale: () => 'en',
      now: () => nowMs,
    });

    for (let i = 0; i < responses.length; i += 1) {
      expect(await h.list()).toEqual([]);
      nowMs += LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS;
    }
    expect(request).toHaveBeenCalledTimes(responses.length);
    expect(await h.list()).toEqual([]);
    expect(request).toHaveBeenCalledTimes(responses.length + 1);
  });

  it('keeps list backoff through background stream RPCs and recovers on actual input', async () => {
    let nowMs = 10_000;
    const request = vi.fn<LiveScreenHostDeps['request']>(
      async (instance, method, _params, _timeoutMs, { recordActivity }) => {
        if (recordActivity) h.resetListBackoff(instance);
        if (method === 'liveScreen.list') {
          return { ok: false, errorCode: 'TIMEOUT', message: 'slow' };
        }
        return {
          ok: true,
          result: {
            ok: true,
            url: 'http://127.0.0.1:41234/live-screen/tok',
            screen: { platform: 'ios', width: 400, height: 800 },
          },
        };
      },
    );
    const h = new LiveScreenHost({
      plugins: () => [ghost('sim', { liveScreen: true, node })],
      request,
      locale: () => 'en',
      now: () => nowMs,
    });
    const listCalls = () => request.mock.calls.filter(([, method]) => method === 'liveScreen.list');
    await h.open('sim', 'UDID-1');

    for (let attempt = 1; attempt <= LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD; attempt += 1) {
      const pending = h.list();
      await h.control('sim', 'UDID-1', {});
      await pending;
      nowMs += 20_000;
      await h.control('sim', 'UDID-1', { keyframe: true });
      await h.open('sim', 'UDID-1', undefined, { reconnect: true });
      await h.input('sim', 'UDID-1', [{ kind: 'release' }]);
      await h.close('sim', 'UDID-1');
      expect(await h.list()).toEqual([]);
      expect(listCalls()).toHaveLength(attempt);
      nowMs += LIVE_SCREEN_LIST_FAILURE_BACKOFF_BASE_MS * 2 ** (attempt - 1) - 20_000;
    }

    expect(await h.list()).toEqual([]);
    expect(listCalls()).toHaveLength(LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD);
    await h.input('sim', 'UDID-1', [{ kind: 'press', button: 'home' }]);
    expect(await h.list()).toEqual([]);
    expect(listCalls()).toHaveLength(LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD + 1);
  });

  it('recovers before the next slow retry on interactive activity, reload, version change, disable/re-enable, or open', async () => {
    let nowMs = 10_000;
    let enabled = true;
    let version = '1.0.0';
    let stuck = true;
    const plugins = () => [ghost('sim', { liveScreen: true, node, version }, enabled)];
    const request = vi.fn(async (_instance: string, method: string) => {
      if (method === 'liveScreen.open') {
        return {
          ok: true as const,
          result: {
            ok: true,
            url: 'http://127.0.0.1:41234/live-screen/tok',
            screen: { platform: 'ios', width: 400, height: 800 },
          },
        };
      }
      return stuck
        ? { ok: false as const, errorCode: 'TIMEOUT' as const, message: 'slow' }
        : okScreens('RECOVERED');
    });
    const h = new LiveScreenHost({
      plugins,
      request,
      locale: () => 'en',
      now: () => nowMs,
    });

    const exhaustTimeouts = async () => {
      stuck = true;
      for (let i = 0; i < LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD; i += 1) {
        nowMs += LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS;
        await h.list();
      }
    };

    await exhaustTimeouts();
    stuck = false;
    expect(await h.list()).toEqual([]);
    h.resetListBackoff('sim');
    expect((await h.list()).map((s) => s.id)).toEqual(['RECOVERED']);

    await exhaustTimeouts();
    stuck = false;
    h.clearPlugin('sim', { preserveListBackoff: true });
    expect(await h.list()).toEqual([]);
    h.clearPlugin('sim');
    expect((await h.list()).map((s) => s.id)).toEqual(['RECOVERED']);

    await exhaustTimeouts();
    stuck = false;
    version = '1.0.1';
    expect((await h.list()).map((s) => s.id)).toEqual(['RECOVERED']);

    await exhaustTimeouts();
    stuck = false;
    enabled = false;
    expect(await h.list()).toEqual([]);
    enabled = true;
    expect((await h.list()).map((s) => s.id)).toEqual(['RECOVERED']);

    await exhaustTimeouts();
    stuck = false;
    await h.open('sim', 'RECOVERED');
    expect((await h.list()).map((s) => s.id)).toEqual(['RECOVERED']);

    await exhaustTimeouts();
    stuck = false;
    h.clearAll();
    expect((await h.list()).map((s) => s.id)).toEqual(['RECOVERED']);
  });

  it('prevents stale in-flight failures from poisoning backoff after resetListBackoff or clearPlugin', async () => {
    let resolveSlow: ((value: { ok: false; errorCode: 'TIMEOUT'; message: string }) => void) | null =
      null;
    let callCount = 0;
    const request = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1 || callCount === 3) {
        return new Promise<{ ok: false; errorCode: 'TIMEOUT'; message: string }>((resolve) => {
          resolveSlow = resolve;
        });
      }
      return okScreens('FRESH');
    });
    const h = new LiveScreenHost({
      plugins: () => [ghost('sim', { liveScreen: true, node })],
      request,
      locale: () => 'en',
    });

    const first = h.list();
    h.resetListBackoff('sim');
    resolveSlow!({ ok: false, errorCode: 'TIMEOUT', message: 'stale' });
    expect(await first).toEqual([]);
    expect((await h.list()).map((s) => s.id)).toEqual(['FRESH']);

    const third = h.list();
    h.clearPlugin('sim');
    resolveSlow!({ ok: false, errorCode: 'TIMEOUT', message: 'stale-before-reload' });
    expect(await third).toEqual([]);
    expect((await h.list()).map((s) => s.id)).toEqual(['FRESH']);
  });

  it('discards stale in-flight screens resolved after clearPlugin or clearAll', async () => {
    let resolvePending: ((value: ReturnType<typeof okScreens>) => void) | null = null;
    const request = vi.fn(
      () =>
        new Promise<ReturnType<typeof okScreens>>((resolve) => {
          resolvePending = resolve;
        }),
    );
    const h = new LiveScreenHost({
      plugins: () => [ghost('sim', { liveScreen: true, node })],
      request,
      locale: () => 'en',
    });

    const first = h.list();
    h.clearPlugin('sim');
    resolvePending!(okScreens('STALE-1'));
    expect(await first).toEqual([]);

    const second = h.list();
    h.clearAll();
    resolvePending!(okScreens('STALE-2'));
    expect(await second).toEqual([]);
  });

  it('keeps a still-timing-out plugin slowed after a targeted bypass probe without querying other plugins', async () => {
    let nowMs = 10_000;
    let simStuck = true;
    const request = vi.fn(async (instance: string) =>
      instance === 'other' || simStuck
        ? { ok: false as const, errorCode: 'TIMEOUT' as const, message: 'slow' }
        : okScreens('RECOVERED'),
    );
    const h = new LiveScreenHost({
      plugins: () => [
        ghost('sim', { liveScreen: true, node }),
        ghost('other', { liveScreen: true, node }),
      ],
      request,
      locale: () => 'en',
      now: () => nowMs,
    });

    for (let i = 0; i < LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD; i += 1) {
      nowMs += LIVE_SCREEN_LIST_FAILURE_BACKOFF_MAX_MS;
      expect(await h.list()).toEqual([]);
    }
    const otherCalls = request.mock.calls.filter(([id]) => id === 'other').length;

    expect(await h.list({ bypassBackoffFor: 'sim' })).toEqual([]);
    expect(request.mock.calls.filter(([id]) => id === 'other')).toHaveLength(otherCalls);
    expect(await h.list()).toEqual([]);
    expect(request.mock.calls.filter(([id]) => id === 'sim')).toHaveLength(
      LIVE_SCREEN_LIST_TIMEOUT_SLOW_RETRY_THRESHOLD + 1,
    );

    simStuck = false;
    expect((await h.list({ bypassBackoffFor: 'sim' })).map((s) => s.id)).toEqual(['RECOVERED']);
    expect(request.mock.calls.filter(([id]) => id === 'other')).toHaveLength(otherCalls);
    expect((await h.list()).map((s) => s.id)).toEqual(['RECOVERED']);
  });
});

describe('live screen list last known screens', () => {
  const node = { entry: 'worker.cjs', protocol: 'json-rpc-stdio' };
  type Reply = Awaited<ReturnType<LiveScreenHostDeps['request']>>;
  const timeout: Reply = { ok: false, errorCode: 'TIMEOUT', message: 'slow' };
  const screens = (...ids: string[]): Reply => ({
    ok: true,
    result: {
      ok: true,
      screens: ids.map((id) => ({ id, name: 'Phone', platform: 'ios', state: 'running' })),
    },
  });

  function fixture() {
    const plugin = ghost('sim', { liveScreen: true, node, version: '1.0.0' });
    const state = { nowMs: 10_000, plugins: [plugin] };
    const request = vi.fn<LiveScreenHostDeps['request']>(async () => timeout);
    const h = new LiveScreenHost({
      plugins: () => state.plugins,
      request,
      locale: () => 'en',
      now: () => state.nowMs,
    });
    const shown = async () => (await h.list({ keepLastKnown: true })).map((s) => s.id);
    const hold = () => {
      let release!: (reply: Reply) => void;
      request.mockImplementationOnce(() => new Promise<Reply>((resolve) => { release = resolve; }));
      return (reply: Reply) => release(reply);
    };
    const remember = async () => {
      request.mockResolvedValueOnce(screens('A'));
      expect(await shown()).toEqual(['A']);
    };
    return { h, plugin, state, request, shown, hold, remember };
  }

  it('shows the last known screens through timeouts and backoff only to callers that ask for them', async () => {
    const { h, request, shown, remember } = fixture();
    await remember();
    expect(await shown()).toEqual(['A']);
    expect(await shown()).toEqual(['A']);
    expect(request).toHaveBeenCalledTimes(2);
    expect(await h.list()).toEqual([]);
    expect(await h.list({ bypassBackoffFor: 'sim' })).toEqual([]);
  });

  it('does not confirm a last known screen for an open that joins a listing request', async () => {
    const { h, shown, hold, remember } = fixture();
    await remember();
    const release = hold();
    const display = shown();
    const confirm = h.list({ bypassBackoffFor: 'sim' });
    release(timeout);
    expect(await display).toEqual(['A']);
    expect(await confirm).toEqual([]);
  });

  it('replaces the last known screens with an explicit empty list', async () => {
    const { request, shown, remember } = fixture();
    await remember();
    request.mockResolvedValueOnce(screens());
    expect(await shown()).toEqual([]);
    expect(await shown()).toEqual([]);
  });

  it.each<[string, Reply]>([
    ['the plugin answers DISABLED', { ok: true, result: { ok: false, errorCode: 'DISABLED' } }],
    ['the plugin answers UNSUPPORTED', { ok: true, result: { ok: false, errorCode: 'UNSUPPORTED' } }],
    ['the host denies the request', { ok: false, errorCode: 'PERMISSION_DENIED', message: 'denied' }],
  ])('forgets the screens when %s', async (_reason, reply) => {
    const { request, shown, remember } = fixture();
    await remember();
    request.mockResolvedValueOnce(reply);
    expect(await shown()).toEqual([]);
    expect(await shown()).toEqual([]);
  });

  it('keeps the screens when the plugin process exits', async () => {
    const { request, shown, remember } = fixture();
    await remember();
    request.mockResolvedValueOnce({ ok: false, errorCode: 'PROCESS_EXITED', message: 'gone' });
    expect(await shown()).toEqual(['A']);
  });

  it('never lets last known screens push out screens another plugin just confirmed', async () => {
    const { state, request, shown } = fixture();
    const crowd = Array.from({ length: 64 }, (_, index) => `S${index}`);
    request.mockResolvedValueOnce(screens(...crowd));
    expect(await shown()).toHaveLength(64);
    state.plugins = [...state.plugins, ghost('other', { liveScreen: true, node })];
    request.mockResolvedValueOnce(timeout).mockResolvedValueOnce(screens('NEW'));
    const ids = await shown();
    expect(ids).toEqual([...crowd.slice(0, 63), 'NEW']);
  });

  it('keeps plugins in the same order while one of them times out', async () => {
    const { state, request, shown } = fixture();
    state.plugins = [...state.plugins, ghost('other', { liveScreen: true, node })];
    request.mockResolvedValueOnce(screens('A')).mockResolvedValueOnce(screens('B'));
    expect(await shown()).toEqual(['A', 'B']);
    request.mockResolvedValueOnce(timeout).mockResolvedValueOnce(screens('B'));
    expect(await shown()).toEqual(['A', 'B']);
  });

  it.each([
    ['disabled', (f: ReturnType<typeof fixture>) => { f.plugin.enabled = false; }],
    ['uninstalled', (f: ReturnType<typeof fixture>) => { f.state.plugins = []; }],
    ['updated', (f: ReturnType<typeof fixture>) => { f.plugin.manifest.version = '1.0.1'; }],
    ['moved', (f: ReturnType<typeof fixture>) => { f.plugin.dir = '/other/sim'; }],
    ['stopped for good', (f: ReturnType<typeof fixture>) => { f.h.clearPlugin('sim'); }],
    ['switched to another account', (f: ReturnType<typeof fixture>) => { f.h.clearAll(); }],
  ])('drops the last known screens once the plugin is %s', async (_change, change) => {
    const f = fixture();
    await f.remember();
    expect(await f.shown()).toEqual(['A']);
    change(f);
    expect(await f.shown()).toEqual([]);
  });

  it('keeps the last known screens when only the idle sandbox stops', async () => {
    const { h, shown, remember } = fixture();
    await remember();
    h.clearPlugin('sim', { preserveListBackoff: true });
    expect(await shown()).toEqual(['A']);
  });

  it.each([
    ['disabled', (f: ReturnType<typeof fixture>) => { f.plugin.enabled = false; }],
    ['updated', (f: ReturnType<typeof fixture>) => { f.plugin.manifest.version = '1.0.1'; }],
    ['stopped for good', (f: ReturnType<typeof fixture>) => { f.h.clearPlugin('sim'); }],
    ['switched to another account', (f: ReturnType<typeof fixture>) => { f.h.clearAll(); }],
  ])('ignores a late answer after the plugin is %s', async (_change, change) => {
    const f = fixture();
    await f.remember();
    const release = f.hold();
    const late = f.shown();
    change(f);
    release(screens('STALE'));
    expect(await late).toEqual([]);
    f.plugin.enabled = true;
    expect(await f.shown()).toEqual([]);
  });

  it.each([
    ['disabled', false, (f: ReturnType<typeof fixture>) => { f.plugin.enabled = false; }],
    ['updated', false, (f: ReturnType<typeof fixture>) => { f.plugin.manifest.version = '1.0.1'; }],
    ['stopped for good', false, (f: ReturnType<typeof fixture>) => { f.h.clearPlugin('sim'); }],
    ['switched to another account', true, (f: ReturnType<typeof fixture>) => { f.h.clearAll(); }],
  ])('drops screens already answered when the plugin is %s before the rest answer', async (_change, all, change) => {
    const f = fixture();
    f.state.plugins = [...f.state.plugins, ghost('other', { liveScreen: true, node })];
    f.request.mockResolvedValueOnce(screens('OLD'));
    const release = f.hold();
    const answered = f.h.list({ bypassBackoffFor: 'sim' });
    const spanning = f.h.list();
    expect((await answered).map((s) => s.id)).toEqual(['OLD']);
    change(f);
    release(screens('REST'));
    expect((await spanning).map((s) => s.id)).toEqual(all ? [] : ['REST']);
  });

  it.each<[string, Reply, string[]]>([
    ['the host denies it', { ok: false, errorCode: 'PERMISSION_DENIED', message: 'denied' }, []],
    ['the plugin cannot find that screen', { ok: true, result: { ok: false, errorCode: 'NOT_FOUND' } }, ['A', 'B']],
    ['the plugin says that screen is off', { ok: true, result: { ok: false, errorCode: 'NOT_RUNNING' } }, ['A', 'B']],
    ['it times out', timeout, ['A', 'B']],
  ])('after an open fails because %s, a timed out list shows the right screens', async (_reason, reply, left) => {
    const { h, request, shown } = fixture();
    request.mockResolvedValueOnce(screens('A', 'B'));
    expect(await shown()).toEqual(['A', 'B']);
    request.mockResolvedValueOnce(reply);
    await expect(h.open('sim', 'A')).rejects.toThrow();
    expect(await shown()).toEqual(left);
  });

  it('keeps the screens of a newer version when an open sent to the old one is denied', async () => {
    const { h, plugin, request, shown, hold, remember } = fixture();
    await remember();
    const release = hold();
    const opening = h.open('sim', 'A');
    plugin.manifest.version = '1.0.1';
    request.mockResolvedValueOnce(screens('NEW'));
    expect(await shown()).toEqual(['NEW']);
    release({ ok: false, errorCode: 'PERMISSION_DENIED', message: 'denied' });
    await expect(opening).rejects.toThrow();
    expect(await shown()).toEqual(['NEW']);
  });

  it('never shows an old request the screens listed after switching account', async () => {
    const { h, state, request, shown, hold, remember } = fixture();
    await remember();
    request.mockResolvedValueOnce(timeout);
    expect(await shown()).toEqual(['A']);
    state.plugins = [...state.plugins, ghost('other', { liveScreen: true, node })];
    const release = hold();
    const old = shown();
    h.clearAll();
    request.mockResolvedValueOnce(screens('NEXT')).mockResolvedValueOnce(screens('OTHER'));
    expect(await shown()).toEqual(['NEXT', 'OTHER']);
    release(screens('LATE'));
    expect(await old).toEqual([]);
  });

  it('reads the installed plugins once more after waiting, however many plugins there are', async () => {
    const { h, state, request } = fixture();
    state.plugins = ['a', 'b', 'c', 'd'].map((id) => ghost(id, { liveScreen: true, node }));
    request.mockImplementation(async (id) => screens(id));
    expect(await h.list({ keepLastKnown: true })).toHaveLength(4);
    request.mockImplementation(async () => timeout);
    expect(await h.list({ keepLastKnown: true })).toHaveLength(4);
    let reads = 0;
    const { plugins } = state;
    Object.defineProperty(state, 'plugins', { get: () => { reads += 1; return plugins; } });
    expect(await h.list({ keepLastKnown: true })).toHaveLength(4);
    expect(reads).toBe(2);
  });
});

describe('live screen ownership while a stream reopens', () => {
  function gate() {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    return { pending, release };
  }

  function fixture() {
    const plugin = ghost('sim', { liveScreen: true, node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' } });
    const events: string[] = [];
    const resources = new Set<string>();
    const opened = { ok: true, url: 'http://127.0.0.1:41234/live', screen: { platform: 'ios', width: 100, height: 100 } };
    const request = vi.fn<LiveScreenHostDeps['request']>(async (_, method, params) => {
      const { id } = params as { id: string };
      if (method === 'liveScreen.open') {
        events.push('opened ' + id);
        resources.add(id);
        return { ok: true, result: opened };
      }
      events.push('closed ' + id);
      resources.delete(id);
      return { ok: true, result: { ok: true } };
    });
    const h = new LiveScreenHost({ plugins: () => [plugin], request, locale: () => 'en' });
    const reopen = () => h.open('sim', 'phone', 'sim', { reconnect: true });
    return { h, plugin, request, events, resources, opened, reopen };
  }

  it('closes a late reopen before the next generation, without serializing unrelated screens', async () => {
    const { h, request, events, resources, opened, reopen } = fixture();
    await h.open('sim', 'phone');
    const ack = gate();
    request.mockImplementationOnce(async () => {
      await ack.pending;
      resources.add('phone');
      events.push('reopened');
      return { ok: true, result: opened };
    });
    const old = reopen();
    const closing = h.close('sim', 'phone');
    const next = h.open('sim', 'phone');
    await h.open('sim', 'tablet');
    expect(events).toEqual(['opened phone', 'opened tablet']);
    ack.release();
    await Promise.all([old, closing, next]);
    expect(events).toEqual(['opened phone', 'opened tablet', 'reopened', 'closed phone', 'opened phone']);
    await h.close('sim', 'tablet');
    expect(h.hasActiveScreenFor('sim')).toBe(true);
    expect([...resources]).toEqual(['phone']);
    await h.close('sim', 'phone');
    expect(h.hasActiveScreenFor('sim')).toBe(false);
    expect(resources.size).toBe(0);
  });

  it('still releases the original screen when the reopen fails', async () => {
    const { h, request, resources, reopen } = fixture();
    await h.open('sim', 'phone');
    request.mockResolvedValueOnce({ ok: true, result: { ok: false, errorCode: 'NOT_RUNNING' } });
    const old = reopen();
    const closing = h.close('sim', 'phone');
    await expect(old).rejects.toThrow('DESKTOP_SCREEN_NOT_RUNNING');
    await closing;
    expect(h.hasActiveScreenFor('sim')).toBe(false);
    expect(resources.size).toBe(0);
  });

  it.each(['plugin', 'account'])('invalidates queued operations on %s reset', async (scope) => {
    const { h, request, opened, reopen } = fixture();
    const ack = gate();
    request.mockImplementationOnce(async () => {
      await ack.pending;
      return { ok: true, result: opened };
    });
    const old = reopen();
    const closing = h.close('sim', 'phone');
    if (scope === 'plugin') h.clearPlugin('sim');
    else h.clearAll();
    await h.open('sim', 'phone');
    ack.release();
    await expect(old).rejects.toThrow('DESKTOP_SCREEN_UNAVAILABLE');
    await expect(closing).rejects.toThrow('DESKTOP_SCREEN_UNAVAILABLE');
    expect(request).toHaveBeenCalledTimes(2);
    expect(h.hasActiveScreenFor('sim')).toBe(true);
    await h.close('sim', 'phone');
  });

  it('does not dispatch a queued close to a disabled plugin', async () => {
    const { h, plugin, request, opened, reopen } = fixture();
    await h.open('sim', 'phone');
    const ack = gate();
    request.mockImplementationOnce(async () => {
      await ack.pending;
      return { ok: true, result: opened };
    });
    const old = reopen();
    const closing = h.close('sim', 'phone');
    plugin.enabled = false;
    ack.release();
    await expect(old).rejects.toThrow('DESKTOP_SCREEN_UNAVAILABLE');
    await expect(closing).rejects.toThrow('DESKTOP_SCREEN_UNAVAILABLE');
    expect(request).toHaveBeenCalledTimes(2);
    expect(h.hasActiveScreenFor('sim')).toBe(false);
  });

  it('bounds a stalled reopen and ignores its result after close', async () => {
    vi.useFakeTimers();
    try {
      const { h, request, resources, opened, reopen } = fixture();
      await h.open('sim', 'phone');
      const ack = gate();
      request.mockImplementationOnce(async () => {
        await ack.pending;
        return { ok: true, result: opened };
      });
      const timedOut = expect(reopen()).rejects.toThrow('DESKTOP_SCREEN_TIMEOUT');
      const closing = h.close('sim', 'phone');
      await vi.advanceTimersByTimeAsync(15_000);
      await Promise.all([timedOut, closing]);
      ack.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.hasActiveScreenFor('sim')).toBe(false);
      expect(resources.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
