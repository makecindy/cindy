import { describe, expect, it, vi } from 'vitest';

import type { ControlledHostStopResult } from '../hostAttachConsistencyCore.js';
import { createConnectionNoticeGate, createHostServiceRestart, desktopManagedHostTarget } from '../hostServiceRestartCore.js';

const stopped: ControlledHostStopResult = { status: 'stopped', alreadyStopped: false, statusCode: 202 };

function harness(results: Array<ControlledHostStopResult | Error>, cleanly = () => true) {
  const stop = vi.fn(async () => {
    const next = results.shift();
    if (!next) throw new Error('no more results');
    if (next instanceof Error) throw next;
    return next;
  });
  const stoppedCleanly = vi.fn(cleanly);
  const reopen = vi.fn();
  const release = vi.fn();
  const holdConnectionNotice = vi.fn(() => release);
  const log = { info: vi.fn(), warn: vi.fn() };
  return {
    stop, stoppedCleanly, reopen, log, release, holdConnectionNotice,
    service: createHostServiceRestart({ stop, stoppedCleanly, holdConnectionNotice, reopen, log }),
  };
}

describe('which background service the button may restart', () => {
  const attachment = { profile: '/profile', instanceId: 'instance-a', baseUrl: 'http://127.0.0.1:4000', pid: 4321, release: { version: '1' } };
  const delegation = { baseUrl: 'http://127.0.0.1:4000', instanceId: 'instance-a', token: 'secret' };
  const offer = (overrides: Partial<Parameters<typeof desktopManagedHostTarget>[0]>) =>
    desktopManagedHostTarget({ hostClientMode: true, unattendedService: false, delegation, attachment, holdConnectionNotice: () => () => {}, ...overrides });

  it('offers the restart only for the Host the desktop started and is connected to', () => {
    expect(offer({})).toEqual({
      profile: '/profile', endpoint: { instanceId: 'instance-a', baseUrl: 'http://127.0.0.1:4000', pid: 4321 },
    });
    expect(JSON.stringify(offer({}))).not.toContain('secret');
  });

  it.each<[string, Partial<Parameters<typeof desktopManagedHostTarget>[0]>]>([
    ['a window that is not a Host client', { hostClientMode: false }],
    ['the background service that starts with the computer', { unattendedService: true }],
    ['a Host given only by address, such as a separately installed one', { attachment: undefined }],
    ['a window without a Host connection', { delegation: null }],
    ['a connection to another Host instance', { delegation: { ...delegation, instanceId: 'instance-b' } }],
    ['a connection to another Host address', { delegation: { ...delegation, baseUrl: 'http://127.0.0.1:5000' } }],
    ['a connection that does not name its Host instance', { delegation: { baseUrl: delegation.baseUrl } }],
  ])('does not offer the restart for %s', (_name, overrides) => {
    expect(offer(overrides)).toBeNull();
  });
});

describe('restarting the background service', () => {
  it('stops an idle background service only when idle, then reopens Cindy', async () => {
    const h = harness([stopped]);
    await expect(h.service.run('if-idle')).resolves.toEqual({ status: 'reopening' });
    expect(h.stop).toHaveBeenCalledExactlyOnceWith({ whenIdle: true, unlessBusy: true });
    expect(h.stoppedCleanly).toHaveBeenCalledOnce();
    expect(h.reopen).toHaveBeenCalledOnce();
    expect(h.stoppedCleanly.mock.invocationCallOrder[0]).toBeLessThan(h.reopen.mock.invocationCallOrder[0]!);
  });

  it.each(['tasks_running', 'requests_active'])('leaves %s alone until the user agrees to interrupt them', async reason => {
    const h = harness([{ status: 'unconfirmed', reason, statusCode: 409 }, stopped]);
    await expect(h.service.run('if-idle')).resolves.toEqual({ status: 'busy' });
    expect(h.reopen).not.toHaveBeenCalled();
    await expect(h.service.run('drain')).resolves.toEqual({ status: 'reopening' });
    expect(h.stop.mock.calls).toEqual([[{ whenIdle: true, unlessBusy: true }], [{ whenIdle: false, unlessBusy: false }]]);
    expect(h.reopen).toHaveBeenCalledOnce();
  });

  it.each<[string, ControlledHostStopResult]>([
    ['a stop that timed out', { status: 'timeout', pidAlive: true, endpointPresent: true, lockBusy: true }],
    ['a refused stop', { status: 'unconfirmed', reason: 'stop_rejected', statusCode: 500 }],
    ['a replaced background service', { status: 'unconfirmed', reason: 'instance_changed', statusCode: 409 }],
    ['busy work while interrupting', { status: 'unconfirmed', reason: 'tasks_running', statusCode: 409 }],
  ])('keeps the window open after %s', async (_name, result) => {
    const h = harness([result]);
    await expect(h.service.run('drain')).resolves.toEqual({ status: 'not-stopped' });
    expect(h.reopen).not.toHaveBeenCalled();
    expect(h.stoppedCleanly).not.toHaveBeenCalled();
  });

  it('does not reopen while the endpoint file or the profile lock is still there', async () => {
    const h = harness([stopped], () => false);
    await expect(h.service.run('if-idle')).resolves.toEqual({ status: 'not-stopped' });
    expect(h.reopen).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledOnce();
  });

  it('reports an unexpected error as not stopped without logging its details', async () => {
    const h = harness([new Error('secret path /Users/someone')]);
    await expect(h.service.run('if-idle')).resolves.toEqual({ status: 'not-stopped' });
    expect(h.reopen).not.toHaveBeenCalled();
    expect(JSON.stringify([h.log.warn.mock.calls, h.log.info.mock.calls])).not.toContain('secret');
  });

  it('logs only the stop status and its reason code', async () => {
    const h = harness([{ status: 'unconfirmed', reason: 'tasks_running', statusCode: 409 }]);
    await h.service.run('if-idle');
    expect(h.log.info).toHaveBeenCalledExactlyOnceWith('background service stop finished',
      { mode: 'if-idle', status: 'unconfirmed', reason: 'tasks_running' });
  });

  it('runs one stop at a time for repeated clicks', async () => {
    let finish!: (result: ControlledHostStopResult) => void;
    const stop = vi.fn(() => new Promise<ControlledHostStopResult>(resolve => { finish = resolve; }));
    const reopen = vi.fn();
    const service = createHostServiceRestart({
      stop, stoppedCleanly: () => true, holdConnectionNotice: () => () => {}, reopen, log: { info: vi.fn(), warn: vi.fn() },
    });
    const first = service.run('if-idle');
    const second = service.run('drain');
    finish({ status: 'unconfirmed', reason: 'requests_active', statusCode: 409 });
    await expect(Promise.all([first, second])).resolves.toEqual([{ status: 'busy' }, { status: 'busy' }]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('does not stop again once Cindy is reopening', async () => {
    const h = harness([stopped]);
    await h.service.run('if-idle');
    await expect(h.service.run('drain')).resolves.toEqual({ status: 'reopening' });
    expect(h.stop).toHaveBeenCalledOnce();
    expect(h.reopen).toHaveBeenCalledOnce();
  });

  it('lets the user retry after a stop that did not finish in time', async () => {
    const h = harness([{ status: 'timeout', pidAlive: true, endpointPresent: false, lockBusy: true }, { ...stopped, alreadyStopped: true }]);
    await expect(h.service.run('if-idle')).resolves.toEqual({ status: 'not-stopped' });
    await expect(h.service.run('if-idle')).resolves.toEqual({ status: 'reopening' });
    expect(h.reopen).toHaveBeenCalledOnce();
  });

  it('keeps the old window from showing a lost connection while the background service stops, and while Cindy reopens', async () => {
    const h = harness([stopped]);
    await h.service.run('if-idle');
    expect(h.holdConnectionNotice.mock.invocationCallOrder[0]).toBeLessThan(h.stop.mock.invocationCallOrder[0]!);
    expect(h.release).not.toHaveBeenCalled();
  });

  it.each<[string, Array<ControlledHostStopResult | Error>, () => boolean]>([
    ['running tasks', [{ status: 'unconfirmed', reason: 'tasks_running', statusCode: 409 }], () => true],
    ['a stop that did not finish', [{ status: 'timeout', pidAlive: true, endpointPresent: true, lockBusy: true }], () => true],
    ['a leftover endpoint file', [stopped], () => false],
    ['an unexpected error', [new Error('boom')], () => true],
  ])('shows the real connection state again after %s', async (_name, results, cleanly) => {
    const h = harness(results, cleanly);
    await h.service.run('if-idle');
    expect(h.holdConnectionNotice).toHaveBeenCalledOnce();
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.reopen).not.toHaveBeenCalled();
  });
});

describe('connection notice during a planned stop', () => {
  it('publishes the current state once the last hold ends, and only once per hold', () => {
    const publish = vi.fn();
    const gate = createConnectionNoticeGate(publish);
    expect(gate.held).toBe(false);
    const first = gate.hold();
    const second = gate.hold();
    expect(gate.held).toBe(true);
    first();
    first();
    expect(gate.held).toBe(true);
    expect(publish).not.toHaveBeenCalled();
    second();
    expect(gate.held).toBe(false);
    expect(publish).toHaveBeenCalledOnce();
  });
});
