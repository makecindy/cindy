import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackgroundResults } from '../backgroundResults';
import { setSilencedRunProbe } from '../../scheduler-host/silent-output';
import { createTurnNotificationRegistry, stampTurnCompletionPolicy } from '../../maker-ipc/turnNotificationState';
import type { HookContinuationWatchRequest, HookSessionRunner } from '../dispatcher';

function fixture(key = 'telegram:dm:bot:user:g0') {
  let watch!: HookContinuationWatchRequest;
  let generation = 0;
  const send = vi.fn(() => true);
  const sender = vi.fn(() => send);
  const get = vi.fn(() => 'session');
  const allowed = vi.fn(() => true);
  const owned = vi.fn(() => false);
  const cancel = vi.fn(() => watch.onEnd({ status: 'error', finalText: '', errorMessage: 'cancelled', durationMs: 0 }));
  const watchContinuation = vi.fn((req: HookContinuationWatchRequest) => { watch = req; req.onClaim(); return cancel; });
  const output = createBackgroundResults({
    bindings: { get, set() {}, remove() {}, findBySession: () => [{ connectionId: 'conn', externalKey: key }] },
    runner: { watchContinuation } as unknown as HookSessionRunner,
    sender, allowed, owned, generation: () => generation, log: { warn: vi.fn() },
  });
  return { output, send, sender, get, allowed, owned, watchContinuation, cancel,
    watch: () => watch, rotate: () => { generation++; } };
}
const result = { status: 'ok' as const, finalText: '自动执行结果', errorMessage: null, durationMs: 10 };

describe('IM session background results', () => {
  afterEach(() => setSilencedRunProbe(null));

  it.each([
    'telegram:dm:bot:user:g0', 'slack:T:C:1.2', 'slack:dm:T1:U1:g2',
    'team-slack:C1:1.1', 'T1:C1:1.1', 'dm:U1:g2', 'dm:T1:U1:g2',
  ])('forwards %s once, including attachments', (key) => {
    const f = fixture(key);
    f.output.start('session', '/work', 'other-task');
    f.output.start('session', '/work', 'other-task');
    expect(f.watchContinuation).toHaveBeenCalledTimes(1);
    const outcome = { ...result, attachments: [{ mimeType: 'text/plain', dataBase64: 'YQ==', name: 'a.txt' }] };
    f.watch().onSettling?.();
    f.watch().onEnd(outcome);
    f.watch().onEnd(outcome);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn.end', payload: expect.objectContaining({
      status: 'ok', finalText: result.finalText, usage: { durationMs: 10 },
      background: true, externalKey: key, attachments: outcome.attachments,
    }) }));
  });

  it.each(['x:post:1', 'discord:dm:100000000000000001:200000000000000002:g0', 'matrix:channel-1', 'arbitrary', 'dm:U1:invalid', 'T1:C1:invalid'])(
    'does not observe unsupported lane %s', (key) => {
      const f = fixture(key);
      f.output.start('session', '/work', 'other-task');
      expect(f.watchContinuation).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
    },
  );

  it('excludes old servers and turns already owned by normal IM/reopen delivery', () => {
    const f = fixture();
    f.owned.mockReturnValue(true);
    f.output.start('session', '/work', 'other-task');
    f.output.start('session', '/work', 'provider-wake');
    expect(f.watchContinuation).not.toHaveBeenCalled();
    f.owned.mockReturnValue(false);
    f.sender.mockReturnValue(undefined as never);
    f.output.start('session', '/work', 'other-task');
    expect(f.watchContinuation).not.toHaveBeenCalled();
  });

  it.each(['binding', 'directory', 'connection', 'account'] as const)('discards late results after %s changes', (kind) => {
    const f = fixture();
    f.output.start('session', '/work', 'other-task');
    f.watch().onSettling?.();
    if (kind === 'binding') f.get.mockReturnValue('replacement');
    if (kind === 'directory') f.allowed.mockReturnValue(false);
    if (kind === 'connection') f.sender.mockReturnValue(vi.fn());
    if (kind === 'account') f.rotate();
    f.watch().onEnd(result);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('teardown suppresses the observer cancellation result', () => {
    const f = fixture();
    f.output.start('session', '/work', 'other-task');
    f.output.clear();
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('a cancelled preflight cannot claim the next turn', () => {
    const f = fixture();
    f.output.start('session', '/work', 'other-task');
    const abandoned = f.watch();
    f.output.cancel('session');
    f.output.start('session', '/work', 'other-task');
    abandoned.onEnd(result);
    expect(f.send).not.toHaveBeenCalled();
    f.watch().onSettling?.();
    f.watch().onEnd(result);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it('relays only scheduler, other-task and harness wake-up turns, never desktop input', () => {
    const f = fixture();
    f.output.start('session', '/work');
    f.watch().onSettling?.(undefined);
    f.watch().onEnd(result);
    expect(f.send).not.toHaveBeenCalled();

    f.output.start('session', '/work');
    f.watch().onSettling?.({ kind: 'scheduler', scheduleId: 's', runId: 'r' });
    f.watch().onEnd(result);
    expect(f.send).toHaveBeenCalledOnce();

    f.output.start('session', '/work', 'other-task');
    f.watch().onSettling?.(undefined);
    f.watch().onEnd(result);
    expect(f.send).toHaveBeenCalledTimes(2);

    f.output.start('session', '/work', 'provider-wake');
    f.watch().onSettling?.(undefined);
    f.watch().onEnd(result);
    expect(f.send).toHaveBeenCalledTimes(3);
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ payload: expect.objectContaining({ background: true }) }));
  });

  it('keeps a silenced scheduler run quiet but still delivers its failure', () => {
    const silencedRuns = new Set(['quiet-run']);
    setSilencedRunProbe((runId) => silencedRuns.has(runId));
    const origin = (runId: string) => ({ kind: 'scheduler' as const, scheduleId: 's', runId });
    const f = fixture();

    f.output.start('session', '/work');
    f.watch().onSettling?.(origin('quiet-run'));
    silencedRuns.delete('quiet-run');
    f.watch().onSettling?.();
    f.watch().onEnd(result);
    expect(f.send).not.toHaveBeenCalled();

    silencedRuns.add('failed-run');
    f.output.start('session', '/work');
    f.watch().onSettling?.(origin('failed-run'));
    f.watch().onEnd({ status: 'error', finalText: '', errorMessage: 'boom', durationMs: 1 });
    expect(f.send).toHaveBeenCalledOnce();

    f.output.start('session', '/work');
    f.watch().onSettling?.(origin('notified-run'));
    f.watch().onEnd(result);
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it('uses the terminal event after the project silence record is cleared', () => {
    const f = fixture();
    const registry = createTurnNotificationRegistry({ isProjectKeyMuted: () => true });
    f.output.start('session', '/work');
    registry.beginTurn('session', { mode: 'notify', projectKey: 'local:/work' });
    const origin = { kind: 'scheduler' as const, scheduleId: 's', runId: 'ordinary-run' };
    const completion = { type: 'done' as const, data: {}, turnOrigin: origin };
    stampTurnCompletionPolicy(registry, 'session', completion);
    registry.settleTurn('session', 'done');
    f.watch().onSettling?.(origin, completion);
    f.watch().onEnd(result);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('ignores empty output and admits the following turn during attachment collection', () => {
    const f = fixture();
    f.output.start('session', '/work', 'other-task');
    const first = f.watch();
    first.onSettling?.();
    f.output.start('session', '/work', 'other-task');
    expect(f.watchContinuation).toHaveBeenCalledTimes(2);
    first.onEnd({ ...result, finalText: '' });
    f.watch().onSettling?.();
    f.watch().onEnd(result);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it('forwards official Feishu other-task and provider-wake turns via resolveFeishuTarget without relaying desktop or scheduled runs', async () => {
    const feishuKey = 'feishu:topic:cli_app:oc_chat:om_root:ou_owner:g1';
    let watch!: HookContinuationWatchRequest;
    let generation = 0;
    const feishuSend = vi.fn(async () => {});
    const resolveFeishuTarget = vi.fn<() => Promise<{ send: typeof feishuSend } | null>>(async () => ({ send: feishuSend }));
    const get = vi.fn(() => 'session');
    const warn = vi.fn();
    const watchContinuation = vi.fn((req: HookContinuationWatchRequest) => {
      watch = req;
      req.onClaim();
      return vi.fn();
    });
    const output = createBackgroundResults({
      bindings: { get, set() {}, remove() {}, findBySession: () => [{ connectionId: 'slack:acct:feishu', externalKey: feishuKey }] },
      runner: { watchContinuation } as unknown as HookSessionRunner,
      sender: () => undefined,
      allowed: () => false,
      owned: () => false,
      resolveFeishuTarget,
      generation: () => generation,
      log: { warn },
    });

    output.start('session', '/work');
    output.start('session', '/work', 'scheduled-followup');
    expect(watchContinuation).not.toHaveBeenCalled();

    output.start('session', '/work', 'other-task');
    expect(watchContinuation).toHaveBeenCalledTimes(1);
    expect(watch.isDirAuthorized?.('/work')).toBe(true);
    expect(watch.isDirAuthorized?.('/other')).toBe(false);
    watch.onSettling?.(undefined);
    watch.onEnd(result);
    await vi.waitFor(() => expect(feishuSend).toHaveBeenCalledTimes(1));
    expect(feishuSend).toHaveBeenCalledWith(result.finalText, expect.any(String));

    output.start('session', '/work', 'provider-wake');
    watch.onSettling?.({ kind: 'scheduler', scheduleId: 's', runId: 'r' });
    watch.onEnd(result);
    await Promise.resolve();
    expect(feishuSend).toHaveBeenCalledTimes(1);

    output.start('session', '/work', 'provider-wake');
    watch.onSettling?.(undefined);
    watch.onEnd({ status: 'ok', finalText: '跟进结果', errorMessage: null, durationMs: 5 });
    await vi.waitFor(() => expect(feishuSend).toHaveBeenCalledTimes(2));

    const registry = createTurnNotificationRegistry({ isProjectKeyMuted: () => true });
    output.start('session', '/work', 'other-task');
    registry.beginTurn('session', { mode: 'notify', projectKey: 'local:/work' });
    const completion = { type: 'done' as const, data: {} };
    stampTurnCompletionPolicy(registry, 'session', completion);
    registry.settleTurn('session', 'done');
    watch.onSettling?.(undefined, completion);
    watch.onEnd(result);
    await Promise.resolve();
    expect(feishuSend).toHaveBeenCalledTimes(2);

    output.start('session', '/work', 'other-task');
    watch.onSettling?.(undefined);
    let release!: (target: { send: typeof feishuSend } | null) => void;
    resolveFeishuTarget.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    watch.onEnd(result);
    generation += 1;
    release({ send: feishuSend });
    await Promise.resolve();
    expect(feishuSend).toHaveBeenCalledTimes(2);

    feishuSend.mockRejectedValueOnce(new Error('CARD_CONNECTION_UNAVAILABLE'));
    output.start('session', '/work', 'other-task');
    watch.onSettling?.(undefined);
    watch.onEnd(result);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('background feishu result could not be sent'));
  });

  it('forwards live upload availability changes to watchContinuation', () => {
    let available = true;
    let watch!: HookContinuationWatchRequest;
    const rawUpload = Object.assign(
      vi.fn(async () => '00000000-0000-4000-8000-000000000001'),
      { maxBytes: 1024, isAvailable: () => available },
    );
    const send = vi.fn(() => true);
    const output = createBackgroundResults({
      bindings: { get: () => 'session', set() {}, remove() {}, findBySession: () => [{ connectionId: 'conn', externalKey: 'telegram:dm:bot:user:g0' }] },
      runner: {
        watchContinuation: (req: HookContinuationWatchRequest) => {
          watch = req;
          req.onClaim();
          return () => {};
        },
      } as unknown as HookSessionRunner,
      sender: () => send,
      allowed: () => true,
      owned: () => false,
      generation: () => 0,
      upload: () => rawUpload,
      log: { warn: vi.fn() },
    });

    output.start('session', '/work', 'other-task');
    expect(watch.uploadAttachment?.isAvailable?.()).toBe(true);
    available = false;
    expect(watch.uploadAttachment?.isAvailable?.()).toBe(false);
  });
});
