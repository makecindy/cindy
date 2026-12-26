import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/app', getPath: () => '/app/Cindy' },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

import { WaylandGlobalShortcutsService } from '../WaylandGlobalShortcutsService.js';

const VOICE_SHORTCUT = { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' } as const;

function createFakeHelper() {
  const requests: Array<{ id: number; op: string }> = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    kill: () => true,
  });
  child.stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) requests.push(JSON.parse(line));
  });
  return {
    child: child as unknown as ChildProcessWithoutNullStreams,
    requests,
    send: (message: object) => child.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`)),
    exit: (code: number | null, signal: string | null = null) => {
      child.exitCode = code;
      child.emit('exit', code, signal);
    },
    breakPipe: () => child.stdin.emit('error', new Error('EPIPE')),
  };
}

type FakeHelper = ReturnType<typeof createFakeHelper>;

describe('Wayland shortcut configuration when the helper ends before replying', () => {
  let service: WaylandGlobalShortcutsService;
  let helpers: FakeHelper[];

  async function connectLatestHelper(): Promise<FakeHelper> {
    const helper = helpers.at(-1)!;
    helper.send({ type: 'ready', available: true, version: 2, shortcuts: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(service.getStatus().portalAvailable).toBe(true);
    return helper;
  }

  async function beginConfigure(helper: FakeHelper) {
    const result = service.configureShortcuts([VOICE_SHORTCUT]);
    await vi.advanceTimersByTimeAsync(0);
    expect(helper.requests.at(-1)).toMatchObject({ op: 'bind' });
    return { result, requestId: helper.requests.at(-1)!.id };
  }

  function replyBound(helper: FakeHelper, id: number) {
    helper.send({ id, ok: true, shortcuts: [{ id: 'voice-input', triggerDescription: 'Ctrl+Alt+Space' }] });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    helpers = [];
    service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
      resolveHelperScriptPath: () => '/opt/portal.py',
      resolveAppId: () => 'cindy',
      resolveStateFilePath: () => null,
      spawnProcess: () => {
        const helper = createFakeHelper();
        helpers.push(helper);
        return helper.child;
      },
    });
    void service.start();
  });

  afterEach(() => {
    service.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each([
    { ending: 'exits with an error code', end: (helper: FakeHelper) => helper.exit(1) },
    { ending: 'is killed by a signal', end: (helper: FakeHelper) => helper.exit(null, 'SIGKILL') },
    { ending: 'closes its input pipe', end: (helper: FakeHelper) => helper.breakPipe() },
  ])('returns a failure that is not marked as cancelled when the helper $ending', async ({ end }) => {
    const helper = await connectLatestHelper();
    const { result } = await beginConfigure(helper);
    end(helper);

    const settled = await result;
    expect(settled).toMatchObject({ ok: false, status: { portalAvailable: false, boundShortcuts: {} } });
    expect(settled).not.toHaveProperty('cancelled');
  });

  it('saves the shortcut on a retry after the helper reconnects', async () => {
    const helper = await connectLatestHelper();
    const failed = await beginConfigure(helper);
    helper.exit(1);
    await expect(failed.result).resolves.toMatchObject({ ok: false });

    await vi.advanceTimersByTimeAsync(1_500);
    expect(helpers).toHaveLength(2);
    const reconnected = await connectLatestHelper();
    const retry = await beginConfigure(reconnected);
    replyBound(reconnected, retry.requestId);
    await expect(retry.result).resolves.toMatchObject({ ok: true });
  });

  it('succeeds and updates the status when the helper replies', async () => {
    const helper = await connectLatestHelper();
    const { result, requestId } = await beginConfigure(helper);
    replyBound(helper, requestId);

    const expectedStatus = {
      portalAvailable: true,
      triggers: { 'voice-input': 'Ctrl+Alt+Space' },
      boundShortcuts: { 'voice-input': true },
    };
    await expect(result).resolves.toMatchObject({ ok: true, status: expectedStatus });
    expect(service.getStatus()).toMatchObject(expectedStatus);
  });

  it('keeps a replaced request cancelled and fails only the latest one when the helper exits', async () => {
    const helper = await connectLatestHelper();
    const first = await beginConfigure(helper);
    const second = await beginConfigure(helper);
    helper.exit(1);

    await expect(first.result).resolves.toMatchObject({ ok: false, cancelled: true });
    const latest = await second.result;
    expect(latest.ok).toBe(false);
    expect(latest).not.toHaveProperty('cancelled');
  });
});
