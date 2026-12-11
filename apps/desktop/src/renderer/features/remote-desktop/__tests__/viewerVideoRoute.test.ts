import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteDesktopConnectionRoute, RemoteDesktopRequest } from '@cindy/device-link';
import {
  DEFAULT_VIEWER_PREFERENCES,
  type RemoteDesktopViewerApi,
} from '../../../../shared/remoteDesktopViewer';
import { DesktopViewerController, type ViewerSnapshot } from '../viewerController';

const runtime = vi.hoisted(() => ({
  post: null as ((message: Record<string, unknown>) => void) | null,
  receive: vi.fn(),
  logInfo: vi.fn(),
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: runtime.logInfo,
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  }),
}));
vi.mock('@cindy/maker-shared/remote-desktop-viewer', () => ({
  mountRemoteDesktopViewer: (_root: HTMLElement, post: typeof runtime.post) => {
    runtime.post = post;
    return { receive: runtime.receive, dispose: vi.fn() };
  },
}));

type Options = {
  linkDirect?: boolean | (() => Promise<boolean>);
  route?: RemoteDesktopConnectionRoute;
  routeAware?: boolean;
  offer?: (count: number) => Promise<unknown>;
};

let controller: DesktopViewerController | null = null;
beforeEach(() => {
  vi.useFakeTimers();
  runtime.receive.mockClear();
  runtime.logInfo.mockClear();
});
afterEach(() => {
  controller?.dispose();
  controller = null;
  vi.useRealTimers();
});

async function mount(options: Options = {}) {
  const offers: RemoteDesktopRequest[] = [];
  const ice = vi.fn(async (_generation: number, _attempt: string, _direct?: boolean) => ({
    kind: 'stun' as const,
  }));
  let leases = 0;
  let snapshot!: ViewerSnapshot;
  const linkDirect = options.linkDirect ?? true;
  const api: RemoteDesktopViewerApi = {
    state: async () => ({
      generation: 1,
      active: true,
      target: { deviceId: 'host', name: 'Computer' },
    }),
    onActive: () => () => {},
    onLocale: () => () => {},
    onCloseRequested: () => () => {},
    ice,
    linkDirect: typeof linkDirect === 'function' ? linkDirect : async () => linkDirect,
    preferences: async () => ({
      ...DEFAULT_VIEWER_PREFERENCES,
      connectionRoute: options.route ?? 'auto',
    }),
    clipboard: async () => {},
    close: async () => {},
    fullscreen: async () => {},
    resize: async () => {},
    rendererReady: async () => {},
    presentationReady: async () => {},
    inputFocus: async () => {},
    request: async (_generation, request) => {
      if (request.op === 'capabilities')
        return {
          version: 1,
          enabled: true,
          canControl: true,
          trickleIce: true,
          ...(options.routeAware === false ? {} : { iceTransportPolicy: true }),
          displays: [
            { id: 'one', width: 1280, height: 720 },
            { id: 'two', width: 1920, height: 1080 },
          ],
        };
      if (request.op === 'start')
        return {
          lease: `lease-${++leases}`,
          controlling: true,
          display: { id: request.displayId ?? 'one', width: 1280, height: 720 },
        };
      if (request.op === 'offer') {
        offers.push(request);
        return options.offer ? options.offer(offers.length) : { sdp: 'answer' };
      }
      return {};
    },
  };
  controller = new DesktopViewerController(api, {} as HTMLElement, (state) => {
    snapshot = state;
  });
  await vi.advanceTimersByTimeAsync(0);
  const lease = () => {
    const init = runtime.receive.mock.calls
      .map(([message]) => message as { type: string; epoch?: string })
      .filter((message) => message.type === 'init')
      .at(-1);
    return init!.epoch!;
  };
  const receive = (message: Record<string, unknown>) =>
    runtime.post?.({ epoch: lease(), ...message });
  const offerRoute = async (attemptId: string) => {
    receive({ type: 'iceConfig', attemptId });
    await vi.advanceTimersByTimeAsync(0);
    receive({ type: 'offer', attemptId, sdp: 'offer' });
    await vi.advanceTimersByTimeAsync(0);
    return (offers.at(-1) as { iceRoute?: string } | undefined)?.iceRoute;
  };
  return { controller: controller!, offers, ice, receive, offerRoute, state: () => snapshot };
}

it('tries direct first while the device link is direct and lets the service choose after it fails', async () => {
  const h = await mount();
  expect(await h.offerRoute('a1')).toBe('direct');
  expect(h.ice).toHaveBeenLastCalledWith(1, 'a1', true);
  h.receive({ type: 'fallback', attemptId: 'a1', reason: 'connect-timeout' });
  expect(await h.offerRoute('a2')).toBeUndefined();
  expect(h.ice).toHaveBeenLastCalledWith(1, 'a2');
  h.receive({ type: 'fallback', attemptId: 'a2', reason: 'connect-timeout' });
  expect(await h.offerRoute('a3')).not.toBe('direct');
  expect(runtime.logInfo).toHaveBeenCalledExactlyOnceWith('remote-desktop direct video attempt ended', {
    reason: 'connect-timeout',
  });
});

it('leaves the choice to the service while the device link is relayed or unknown', async () => {
  const relayed = await mount({ linkDirect: false });
  expect(await relayed.offerRoute('a1')).toBeUndefined();
  expect(relayed.ice).toHaveBeenLastCalledWith(1, 'a1');
  controller?.dispose();

  const broken = await mount({ linkDirect: async () => Promise.reject(new Error('gone')) });
  expect(await broken.offerRoute('b1')).toBeUndefined();
  controller?.dispose();

  const legacy = await mount({ routeAware: false });
  expect(await legacy.offerRoute('c1')).toBeUndefined();
});

it('follows the device link between attempts', async () => {
  let linkDirect = true;
  const h = await mount({ linkDirect: async () => linkDirect });
  expect(await h.offerRoute('a1')).toBe('direct');
  h.receive({ type: 'fallback', attemptId: 'a1', reason: 'capture-pending' });
  await vi.advanceTimersByTimeAsync(0);
  expect(await h.offerRoute('a2')).toBe('direct');
  linkDirect = false;
  h.receive({ type: 'fallback', attemptId: 'a2', reason: 'capture-pending' });
  await vi.advanceTimersByTimeAsync(0);
  expect(await h.offerRoute('a3')).toBeUndefined();
});

it('keeps the route the user picked', async () => {
  const relay = await mount({ route: 'relay' });
  expect(await relay.offerRoute('a1')).not.toBe('direct');
  expect(relay.ice).toHaveBeenLastCalledWith(1, 'a1');
  controller?.dispose();

  const direct = await mount({ route: 'direct', linkDirect: false });
  expect(await direct.offerRoute('b1')).toBe('direct');
  direct.receive({ type: 'fallback', attemptId: 'b1', reason: 'connect-timeout' });
  expect(await direct.offerRoute('b2')).toBe('direct');
});

it('keeps trying direct while the computer waits for screen recording permission', async () => {
  const h = await mount();
  expect(await h.offerRoute('a1')).toBe('direct');
  h.receive({ type: 'fallback', attemptId: 'a1', reason: 'capture-pending' });
  expect(await h.offerRoute('a2')).toBe('direct');
});

it('tries direct again after retry and after switching displays', async () => {
  const h = await mount();
  expect(await h.offerRoute('a1')).toBe('direct');
  h.receive({ type: 'fallback', attemptId: 'a1', reason: 'transport' });
  expect(await h.offerRoute('a2')).toBeUndefined();
  h.controller.retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(await h.offerRoute('a3')).toBe('direct');
  h.receive({ type: 'fallback', attemptId: 'a3', reason: 'transport' });
  expect(await h.offerRoute('a4')).toBeUndefined();
  h.controller.selectDisplay('two');
  await vi.advanceTimersByTimeAsync(0);
  expect(await h.offerRoute('a5')).toBe('direct');
});

it('sends a direct offer refused within two seconds once more after 0.6s', async () => {
  const h = await mount({
    offer: async (count) => {
      if (count === 1) throw new Error('[PRECONDITION_FAILED] DESKTOP_VIDEO_BUSY');
      return { sdp: 'answer' };
    },
  });
  expect(await h.offerRoute('a1')).toBe('direct');
  expect(h.offers).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(600);
  expect(h.offers).toHaveLength(2);
  expect(h.offers[1]).toEqual(h.offers[0]);
  const toRuntime = runtime.receive.mock.calls.map(([message]) => message as { type: string });
  expect(toRuntime.filter((message) => message.type === 'fallback')).toEqual([]);
  expect(toRuntime).toContainEqual(expect.objectContaining({ type: 'answer', sdp: 'answer' }));
  expect(runtime.logInfo).toHaveBeenCalledWith('remote-desktop offer refused', {
    route: 'direct',
    code: 'DESKTOP_VIDEO_BUSY',
    resend: true,
  });
});

it('drops the pending resend when the viewer closes', async () => {
  const h = await mount({
    offer: async () => {
      throw new Error('[PRECONDITION_FAILED] DESKTOP_VIDEO_UNAVAILABLE');
    },
  });
  expect(await h.offerRoute('a1')).toBe('direct');
  h.controller.dispose();
  controller = null;
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.offers).toHaveLength(1);
});

it('does not resend an offer refused on the route the service chose', async () => {
  const h = await mount({
    linkDirect: false,
    offer: async () => {
      throw new Error('[PRECONDITION_FAILED] DESKTOP_VIDEO_BUSY');
    },
  });
  expect(await h.offerRoute('a1')).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.offers).toHaveLength(1);
});
