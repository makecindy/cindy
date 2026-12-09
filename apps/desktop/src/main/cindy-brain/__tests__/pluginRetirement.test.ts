import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginLifecycleInvalidated, PluginRetirement } from '../pluginRetirement.js';
import { GhostConfirmDialogBridge } from '../ghostConfirmDialogBridge.js';
import { GhostFormDialogBridge } from '../ghostFormDialogBridge.js';
import { GhostConfirmSlot } from '../confirmSlot.js';
import { GhostRuntime } from '../runtime/GhostRuntime.js';
import type { InstalledGhost } from '../../../shared/ghost.js';

const ghost = { dir: '/anonymous/plugin', enabled: true,
  approval: { state: 'approved', revision: 'r1' },
  manifest: { schemaVersion: 2, id: 'anonymous', name: 'Anonymous', version: '1', kind: 'chip', entry: 'main.js', confirm: true },
} as InstalledGhost;
function deferred() { let resolve!: () => void; const promise = new Promise<void>(ok => { resolve = ok; }); return { promise, resolve }; }
function setup(revoke = async (_id: string) => {}) {
  let owner = 'account-A', revision = 'r1';
  const invalidate = vi.fn();
  const gate = new PluginRetirement({ identity: () => ({ owner, revision }), revoke, invalidate, timeoutMs: 100 });
  return { gate, invalidate, owner: (value: string) => { owner = value; }, revision: (value: string) => { revision = value; } };
}
afterEach(() => vi.useRealTimers());

describe('instance retirement', () => {
  it('read never admits a runtime or invents history across a boot', () => {
    const f = setup();
    const before = f.gate.read('anonymous');
    expect(before).toMatchObject({ currentEpoch: null, retirement: null, previousBoot: 'unknown' });
    expect(f.invalidate).not.toHaveBeenCalled();
    expect(setup().gate.read('anonymous').bootId).not.toBe(before.bootId);
  });

  it('seals admission synchronously, waits for accepted writes and process exit, then permits a new revision', async () => {
    const exit = deferred(), f = setup(() => exit.promise);
    expect(f.gate.admit('anonymous')).toBeNull();
    const old = f.gate.read('anonymous').currentEpoch;
    const write = f.gate.begin('anonymous');
    const done = f.gate.retire('anonymous');
    expect(f.gate.retire('anonymous')).toBe(done);
    expect(write.current()).toBe(false);
    expect(f.gate.admit('anonymous')).not.toBeNull();
    expect(() => f.gate.begin('anonymous')).toThrow(PluginLifecycleInvalidated);
    write.release(); write.release();
    expect(f.gate.read('anonymous').retirement?.state).toBe('retiring');
    exit.resolve(); await done;
    expect(f.gate.read('anonymous').retirement).toMatchObject({ epoch: old, state: 'retired', oldWritesDrained: true, channelsRevoked: true });
    f.revision('r2');
    expect(f.gate.admit('anonymous')).toBeNull();
    expect(f.gate.read('anonymous').currentEpoch).not.toBe(old);
    expect(f.gate.read('anonymous').retirement?.revision).toBe('r1');
  });

  it('drains captured runs during account teardown while refusing stale work and new admission', async () => {
    const exit = deferred();
    let owner: string | null = 'old';
    const invalidate = vi.fn();
    const gate = new PluginRetirement({ identity: () => owner ? { owner, revision: 'r1' } : null,
      scopeOwner: () => owner, invalidate, revoke: () => exit.promise });
    gate.admit('A'); const old = gate.begin('A');
    owner = null;
    const closing = gate.retireAllForAccountBoundary();
    expect(invalidate).toHaveBeenCalledWith('A');
    expect(old.current()).toBe(false);
    owner = 'new'; expect(gate.admit('A')).not.toBeNull();
    exit.resolve(); await Promise.resolve();
    expect(gate.admit('A')).not.toBeNull();
    old.release(); await closing;
    expect(gate.read('A').retirement).toBeNull();
    expect(gate.admit('A')).toBeNull();
    owner = 'old';
    expect(gate.read('A').retirement).toMatchObject({ state: 'retired', oldWritesDrained: true });
  });

  it('joins an in-progress ordinary retirement at teardown without reviving unknown outcomes', async () => {
    let owner: string | null = 'old';
    const exit = deferred();
    let revision = 'r1';
    const gate = new PluginRetirement({ identity: () => owner ? { owner, revision } : null,
      scopeOwner: () => owner, invalidate() {}, revoke: () => exit.promise });
    gate.admit('A');
    revision = 'r2';
    const ordinary = gate.retire('A');
    await Promise.resolve();
    owner = null;
    const boundary = gate.retireAllForAccountBoundary();
    exit.resolve(); await ordinary; await boundary;
    owner = 'old'; expect(gate.read('A').retirement?.state).toBe('retired');
    const failed = setup(async () => { throw Error('failed'); }); failed.gate.admit('B');
    await expect(failed.gate.retire('B')).rejects.toThrow('failed');
    await expect(failed.gate.retireAllForAccountBoundary()).rejects.toThrow('PLUGIN_ACCOUNT_RETIREMENT_FAILED');
    expect(failed.gate.admit('B')).not.toBeNull();
  });

  it('account teardown waits for every run even when one revoke fails', async () => {
    const writeDone = deferred();
    const gate = new PluginRetirement({ identity: () => ({ owner: 'A', revision: 'r1' }), invalidate() {},
      revoke: async id => { if (id === 'A') throw Error('exit failed'); await writeDone.promise; } });
    gate.admit('A'); gate.admit('B');
    let settled = false;
    const closing = gate.retireAllForAccountBoundary().finally(() => { settled = true; });
    const rejected = expect(closing).rejects.toThrow('PLUGIN_ACCOUNT_RETIREMENT_FAILED');
    await Promise.resolve(); await Promise.resolve(); expect(settled).toBe(false);
    writeDone.resolve(); await rejected;
    expect(gate.admit('A')).not.toBeNull();
    expect(gate.admit('B')).toBeNull();
  });

  it('does not let another instance or account borrow an old receipt', async () => {
    const f = setup(); f.gate.admit('A'); f.gate.admit('B');
    const b = f.gate.begin('B'); await f.gate.retire('A');
    expect(b.current()).toBe(true); b.release();
    expect(f.gate.read('B').retirement).toBeNull();
    f.owner('account-B');
    expect(f.gate.read('A').retirement).toBeNull();
    expect(f.gate.admit('A')).toBeNull();
    expect(f.gate.read('A').retirement).toBeNull();
  });

  it.each(['owner', 'revision'] as const)('fails closed when %s changes while draining', async change => {
    const exit = deferred(), f = setup(() => exit.promise);
    f.gate.admit('A'); const done = f.gate.retire('A'); const rejected = expect(done).rejects.toThrow(PluginLifecycleInvalidated);
    f[change]('changed'); exit.resolve(); await rejected;
    if (change === 'revision') expect(f.gate.read('A').retirement?.state).toBe('unknown');
    else expect(f.gate.read('A').retirement).toBeNull();
  });

  it('timeout stays unknown after a late exit and cannot reopen a generation', async () => {
    vi.useFakeTimers();
    const exit = deferred(), f = setup(() => exit.promise); f.gate.admit('A');
    const done = f.gate.retire('A'); const rejected = expect(done).rejects.toThrow('PLUGIN_RETIREMENT_TIMEOUT');
    await vi.advanceTimersByTimeAsync(100); await rejected;
    exit.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(f.gate.read('A').retirement).toMatchObject({ state: 'unknown', oldWritesDrained: false, retiredAt: null });
    expect(f.gate.admit('A')).not.toBeNull();
  });

  it('blocks a new account while the previous account still owns an undrained operation', async () => {
    const f = setup(); f.gate.admit('A');
    const write = f.gate.begin('A');
    const done = f.gate.retire('A');
    const rejected = expect(done).rejects.toThrow(PluginLifecycleInvalidated);
    f.owner('another');
    expect(f.gate.read('A').retirement).toBeNull();
    expect(f.gate.admit('A')).not.toBeNull();
    write.release(); await rejected;
    expect(f.gate.admit('A')).not.toBeNull();
  });

  it('cannot certify an unobserved generation at first takeover or reuse a previous boot receipt', async () => {
    const old = setup(); old.gate.admit('A'); await old.gate.retire('A');
    const restarted = setup(); await restarted.gate.retire('A');
    expect(restarted.gate.read('A')).toMatchObject({ previousBoot: 'unknown', retirement: null, currentEpoch: null });
    restarted.gate.admit('A');
    expect(restarted.gate.read('A').currentEpoch).not.toBe(old.gate.read('A').retirement?.epoch);
    expect(restarted.gate.read('A').retirement).toBeNull();
  });

  it('seals an epoch before a failing receipt read and never resumes it when the store recovers', async () => {
    let unreadable = false;
    const gate = new PluginRetirement({ identity: () => {
      if (unreadable) throw Error('receipt unreadable');
      return { owner: 'A', revision: 'r1' };
    }, invalidate() {}, revoke: async () => {} });
    gate.admit('A'); const old = gate.begin('A'); unreadable = true;
    await expect(gate.retire('A')).rejects.toThrow('receipt unreadable');
    unreadable = false;
    expect(old.current()).toBe(false); old.release();
    expect(gate.read('A').retirement?.state).toBe('unknown');
    expect(gate.admit('A')).not.toBeNull();
  });

  it('propagates revocation failure without a successful receipt', async () => {
    const f = setup(async () => { throw new Error('exit failed'); }); f.gate.admit('A');
    await expect(f.gate.retire('A')).rejects.toThrow('exit failed');
    expect(f.gate.read('A').retirement?.state).toBe('unknown');
  });

  it('tracks an accepted host operation until its result settles and rejects stale continuation', async () => {
    const work = deferred(), f = setup(); f.gate.admit('A');
    let valid!: () => boolean;
    const call = f.gate.run('A', () => true, async current => { valid = current; await work.promise; return 'old'; });
    const rejected = expect(call).rejects.toThrow(PluginLifecycleInvalidated);
    const done = f.gate.retire('A');
    expect(valid()).toBe(false); expect(f.gate.read('A').retirement?.state).toBe('retiring');
    work.resolve(); await rejected; await done;
  });

  it('uses the real runtime and confirmation slot without turning invalidation into user decline', async () => {
    let requestId = ''; const dismiss = vi.fn();
    const bridge = new GhostConfirmDialogBridge({ sendToWindow: payload => {
      requestId = payload.requestId; return { windowId: 7, dismiss };
    } });
    const destroy = vi.fn();
    const runtime = new GhostRuntime({ adapter: { create: () => ({ load: async () => {}, destroy, crashForTest() {}, onGone() {} }) } });
    const gate = new PluginRetirement({ identity: () => ({ owner: 'A', revision: 'r1' }),
      invalidate: id => bridge.invalidate(id), revoke: async id => { runtime.stop(id); } });
    gate.admit('anonymous'); await runtime.spawn(ghost);
    const slot = new GhostConfirmSlot({ getGhost: () => ghost, beginOperation: id => gate.begin(id),
      showConfirm: params => bridge.request(params) });
    const pending = slot.handleRequest('anonymous', { body: 'Anonymous action?' });
    const oldEpoch = gate.read('anonymous').currentEpoch;
    await gate.retire('anonymous');
    expect(await pending).toMatchObject({ ok: false, errorCode: 'LIFECYCLE_INVALIDATED' });
    expect(dismiss).toHaveBeenCalledWith(requestId);
    expect(bridge.resolve(requestId, true, 7)).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(gate.read('anonymous').retirement).toMatchObject({ epoch: oldEpoch, confirmationsInvalidated: true });
  });

  it('rejects a late already-delivered approval before exposing it to the old caller', async () => {
    const answer = deferred(), f = setup(); f.gate.admit('anonymous');
    const slot = new GhostConfirmSlot({ getGhost: () => ghost, beginOperation: id => f.gate.begin(id),
      showConfirm: async () => { await answer.promise; return true; } });
    const pending = slot.handleRequest('anonymous', { body: 'Anonymous action?' });
    const done = f.gate.retire('anonymous'); answer.resolve();
    expect(await pending).toMatchObject({ ok: false, errorCode: 'LIFECYCLE_INVALIDATED' }); await done;
  });

  it('form invalidation is scoped, dismisses and rejects rather than returning cancel', async () => {
    const ids: string[] = [], dismiss = vi.fn();
    const bridge = new GhostFormDialogBridge({ deliver: payload => { ids.push(payload.requestId); return { windowId: 7, dismiss, onClosed: () => () => {} }; } });
    const a = bridge.request({ ghostId: 'A', ghostName: 'A', spec: { title: 'Test', fields: [] } as never });
    const b = bridge.request({ ghostId: 'B', ghostName: 'B', spec: { title: 'Test', fields: [] } as never });
    const rejected = expect(a).rejects.toThrow(PluginLifecycleInvalidated); bridge.invalidate('A'); await rejected;
    expect(bridge.resolve(7, ids[0]!, { outcome: 'submit', values: {} })).toBe(false);
    expect(bridge.pendingCount).toBe(1); bridge.resolve(7, ids[1]!, { outcome: 'cancel' });
    expect(await b).toEqual({ outcome: 'cancel' });
  });
});
