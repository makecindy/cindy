import { EventEmitter, getEventListeners } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { createSshRootSelectionCore, type SshRootSelectionPorts } from '../sshRootSelectionCore.js';

function sender() {
  return Object.assign(new EventEmitter(), {
    id: 17, mainFrame: { frameToken: 'main', detached: false }, isDestroyed: (): boolean => false,
  });
}

function setup() {
  const link = new AbortController();
  const registration = {
    document: 'original', connection: Symbol(), signal: link.signal,
    owner: { dataOwnerId: 'native', ownerGeneration: 1 },
  };
  const window = sender();
  const live = { window, registration, owner: { ...registration.owner }, hostId: 'host-A' };
  const changes = new EventEmitter();
  type Ports = SshRootSelectionPorts<typeof registration>;
  type Reply = NonNullable<Awaited<ReturnType<Ports['pick']>>>;
  const pending: Array<{
    reply: Reply;
    signal: AbortSignal;
    resolve(value: Reply | null): void;
    reject(reason: unknown): void;
  }> = [];
  const pick = vi.fn<Ports['pick']>((sender, senderFrame, request, signal) => {
    const operation = Promise.withResolvers<Reply | null>();
    pending.push({
      ...operation, signal, reply: { ...request, sender, senderFrame, registration, root: '/srv/team' },
    });
    return operation.promise;
  });
  const current = vi.fn<Ports['current']>(() => live);
  const ports: Ports = {
    current, pick,
    onChange(check) {
      changes.on('changed', check);
      return () => changes.off('changed', check);
    },
  };
  return { ports, current, window, registration, link, changes, pick, pending, live };
}

const cleanup = new Set<() => void>();
afterEach(() => {
  for (const close of cleanup) close();
  cleanup.clear();
});

function fixture() {
  const f = setup();
  const { window, registration, pending, ports, live } = f;
  const core = createSshRootSelectionCore(window, registration, live.hostId, ports);
  cleanup.add(core.retire);
  const select = (s = new AbortController().signal) => core.selectRoot(registration, 'host-A', s);
  async function issue(s?: AbortSignal) {
    const selection = select(s);
    await Promise.resolve();
    const entry = pending.at(-1)!;
    entry.resolve(entry.reply);
    const choice = await selection;
    if (!choice) throw new Error('Expected a directory');
    return choice;
  }
  function detached() {
    expect(core.signal.aborted).toBe(true);
    expect(window.eventNames()).toEqual([]);
    expect(f.changes.listenerCount('changed')).toBe(0);
    expect(getEventListeners(f.link.signal, 'abort')).toHaveLength(0);
  }
  return { ...f, ...core, select, issue, detached };
}

it('targets only the original main frame and returns the five fields consumed by P1', async () => {
  const f = fixture();
  const choice = await f.issue();
  expect(f.pick).toHaveBeenCalledOnce();
  const [window, frame, request, signal] = f.pick.mock.calls[0]!;
  expect(window).toBe(f.window);
  expect(frame).toBe(f.window.mainFrame);
  expect(request).toStrictEqual({ purpose: 'ssh-directory', requestId: expect.any(String), hostId: 'host-A' });
  expect(Object.isFrozen(request)).toBe(true);
  expect(signal.aborted).toBe(false);
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  expect(choice).toStrictEqual({ purpose: 'ssh-directory', registration: f.registration, id: 'host-A',
    root: '/srv/team', assertCurrent: expect.any(Function) });
  expect(choice.registration).toBe(f.registration);
  expect(Object.isFrozen(choice)).toBe(true);
  f.pending[0]!.reply = { ...f.pending[0]!.reply, root: '/' };
  expect(choice.root).toBe('/srv/team');
  choice.assertCurrent();
});

it.each(['/', '/用户/带 空格', '/data/.../a.b', "/one/two's"])('accepts a canonical remote root %s', async root => {
  const f = fixture();
  const selection = f.select();
  await Promise.resolve();
  const item = f.pending[0]!;
  item.resolve({ ...item.reply, root });
  expect((await selection)?.root).toBe(root);
});

it.each(['', 'relative', '~/tmp', 'C:\\work', '\\\\server\\share', '//s', '/s//t', '/s/', '/s/.',
  '/s/../t', '/../x', '/s\0t', '/s\nt', '/s\rt', '/s\tt', '/s\x7f', '/s\x80', '/s\ud800', '/' + 'a'.repeat(4096)])
('denies noncanonical or invalid input at row %#', async root => {
  const f = fixture();
  const selection = f.select();
  await Promise.resolve();
  const item = f.pending[0]!;
  item.resolve({ ...item.reply, root });
  await expect(selection).rejects.toThrow();
});

it('rejects a copied registration, a sibling registration and another host before opening', async () => {
  const f = fixture(), other = fixture();
  f.pick.mockResolvedValue(null);
  for (const registration of [{ ...f.registration }, other.registration]) {
    await expect(f.selectRoot(registration, 'host-A', new AbortController().signal)).rejects.toThrow();
  }
  await expect(f.selectRoot(f.registration, 'host-B', new AbortController().signal)).rejects.toThrow();
  expect(f.pick).not.toHaveBeenCalled();
  expect(f.signal.aborted).toBe(false);
});

it.each(['purpose', 'dev', 'ino', 'inherited', 'host', 'request', 'sender', 'frame', 'detached-frame',
  'registration', 'bare', 'object'])('refuses untrusted reply component %s', async name => {
  const f = fixture(), other = fixture();
  const selection = f.select();
  await Promise.resolve();
  const { reply, resolve } = f.pending[0]!;
  const invalid: Record<string, unknown> = {
    purpose: { ...reply, purpose: 'ssh-draft' },
    dev: { ...reply, dev: '0' }, ino: { ...reply, ino: undefined },
    inherited: Object.assign(Object.create({ ino: '1' }), reply),
    host: { ...reply, hostId: 'host-B' }, request: { ...reply, requestId: 'stale' },
    sender: { ...reply, sender: other.window }, frame: { ...reply, senderFrame: other.window.mainFrame },
    'detached-frame': { ...reply, senderFrame: null },
    registration: { ...reply, registration: { ...f.registration } },
    bare: reply.root, object: { ...reply, root: { root: reply.root, dev: '0', ino: '1' } },
  };
  resolve(invalid[name] as typeof reply);
  await expect(selection).rejects.toThrow();
  expect(f.signal.aborted).toBe(false);
});

it('does not confuse simultaneous requests or reuse an earlier reply', async () => {
  const f = fixture();
  const a = f.select(), b = f.select();
  await Promise.resolve();
  const first = f.pending[0]!, second = f.pending[1]!;
  expect(first.reply.requestId).not.toBe(second.reply.requestId);
  second.resolve(first.reply);
  await expect(b).rejects.toThrow();
  first.resolve(first.reply);
  (await a)!.assertCurrent();
  const third = f.select();
  await Promise.resolve();
  f.pending[2]!.resolve(first.reply);
  await expect(third).rejects.toThrow();
});

it('keeps same-document and subframe navigation while retiring the next main document', async () => {
  const f = fixture();
  const choice = await f.issue();
  f.window.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  f.window.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  f.window.emit('did-start-navigation', {}, '', true, true);
  f.window.emit('did-start-navigation', {}, '', false, false);
  expect(choice.assertCurrent).not.toThrow();
  f.window.emit('did-start-navigation', {}, '', false, true);
  f.detached();
  expect(choice.assertCurrent).toThrow();
});

type Fixture = ReturnType<typeof fixture>;
const changes = {
  navigation: (f: Fixture) => f.window.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
  destroyed: (f: Fixture) => f.window.emit('destroyed'),
  gone: (f: Fixture) => f.window.emit('render-process-gone'),
  disconnected: (f: Fixture) => f.link.abort(),
  retire: (f: Fixture) => f.retire(),
  window: (f: Fixture) => { f.live.window = sender(); },
  senderId: (f: Fixture) => { f.window.id++; },
  frame: (f: Fixture) => { f.window.mainFrame = { ...f.window.mainFrame }; },
  token: (f: Fixture) => { f.window.mainFrame.frameToken = 'next'; },
  detached: (f: Fixture) => { f.window.mainFrame.detached = true; },
  closed: (f: Fixture) => { f.window.isDestroyed = () => true; },
  document: (f: Fixture) => { f.registration.document = 'next'; },
  connection: (f: Fixture) => { f.registration.connection = Symbol(); },
  registration: (f: Fixture) => { f.live.registration = { ...f.registration }; },
  hostId: (f: Fixture) => { f.live.hostId = 'host-B'; },
  account: (f: Fixture) => { f.live.owner.dataOwnerId = 'other'; },
  generation: (f: Fixture) => { f.live.owner.ownerGeneration++; },
  originalOwner: (f: Fixture) => { f.registration.owner.dataOwnerId = 'other'; },
  originalGeneration: (f: Fixture) => { f.registration.owner.ownerGeneration++; },
  missing: (f: Fixture) => { f.current.mockReturnValue(null); },
  error: (f: Fixture) => { f.current.mockImplementation(() => { throw new Error('unavailable'); }); },
};
for (const [name, invalidate] of Object.entries(changes)) {
  it('permanently retires live and pending choices on ' + name, async () => {
    const f = fixture();
    const a = await f.issue(), b = await f.issue();
    const selection = f.select();
    await Promise.resolve();
    const item = f.pending[2]!;
    invalidate(f);
    f.changes.emit('changed');
    f.detached();
    expect(item.signal.aborted).toBe(true);
    expect(a.assertCurrent).toThrow();
    expect(b.assertCurrent).toThrow();
    item.resolve(item.reply);
    await expect(selection).rejects.toThrow();
    await expect(f.select()).rejects.toThrow();
    expect(f.pick).toHaveBeenCalledTimes(3);
    f.retire();
    f.detached();
  });
}

it('rejects a changed target even before a change notification and never revives it', async () => {
  const f = fixture();
  const choice = await f.issue();
  f.live.hostId = 'host-B';
  expect(choice.assertCurrent).toThrow();
  f.live.hostId = 'host-A';
  expect(choice.assertCurrent).toThrow();
  f.detached();
});

it('cancels without issuing a grant, and a picker failure does not expose its message', async () => {
  const f = fixture();
  const a = f.select(), b = f.select();
  await Promise.resolve();
  f.pending[0]!.resolve(null);
  f.pending[1]!.reject(new Error('private path'));
  await expect(a).resolves.toBeNull();
  await expect(b).rejects.toThrow('Original SSH directory selection unavailable');
  expect(f.signal.aborted).toBe(false);
});

it('does not open after abort or a change in the dispatch gap', async () => {
  const f = fixture();
  const controller = new AbortController();
  const selection = f.select(controller.signal);
  controller.abort();
  await expect(selection).rejects.toThrow();
  await expect(f.select(controller.signal)).rejects.toThrow();
  const next = f.select();
  f.live.owner.ownerGeneration++;
  await expect(next).rejects.toThrow();
  expect(f.pick).not.toHaveBeenCalled();
});

it('aborts only the selected request and ignores its late reply even with a pending picker', async () => {
  const f = fixture();
  const controller = new AbortController();
  const first = f.select(controller.signal);
  const second = f.select();
  await Promise.resolve();
  const item = f.pending[0]!, other = f.pending[1]!;
  controller.abort();
  expect(item.signal.aborted).toBe(true);
  expect(other.signal.aborted).toBe(false);
  await expect(first).rejects.toThrow();
  item.resolve(item.reply);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const start = performance.now();
    await wait(1 + Number(process.env.CINDY_TEST_SLOW_FS_SEED ?? 1) % 9);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeGreaterThan(0);
    process.stdout.write('settlement-ms=' + elapsed.toFixed(3) + '\n');
  }
  other.resolve(other.reply);
  (await second)!.assertCurrent();
  expect(f.signal.aborted).toBe(false);
});

it('checks cancellation after the picker resolves and again after issuance', async () => {
  const f = fixture();
  const controller = new AbortController();
  const choice = await f.issue(controller.signal);
  const next = f.select(controller.signal);
  await Promise.resolve();
  const item = f.pending[1]!;
  item.resolve(item.reply);
  controller.abort();
  expect(choice.assertCurrent).toThrow();
  await expect(next).rejects.toThrow();
  (await f.issue()).assertCurrent();
});

it('removes all listeners if binding is revoked while subscribing', () => {
  const f = setup();
  const remove = vi.fn();
  f.ports.onChange = check => {
    f.live.owner.ownerGeneration++;
    check();
    return remove;
  };
  expect(() => createSshRootSelectionCore(f.window, f.registration, f.live.hostId, f.ports)).toThrow();
  expect(remove).toHaveBeenCalledOnce();
  expect(f.window.eventNames()).toEqual([]);
  expect(getEventListeners(f.link.signal, 'abort')).toHaveLength(0);
});

it.each([{ purpose: 'ssh-draft' }, { dev: '1' }, { ino: '2' }])('refuses registration pretending to supply a grant %#', props => {
  const f = setup();
  Object.assign(f.registration, props);
  expect(() => createSshRootSelectionCore(f.window, f.registration, f.live.hostId, f.ports)).toThrow();
  expect(f.pick).not.toHaveBeenCalled();
  expect(f.window.eventNames()).toEqual([]);
});

it('does not transfer a selection across windows even when their numeric ids match', async () => {
  const left = fixture(), right = fixture();
  const other = await right.issue();
  const pending = left.select();
  await Promise.resolve();
  const entry = left.pending[0]!;
  entry.resolve({ ...right.pending[0]!.reply, requestId: entry.reply.requestId });
  await expect(pending).rejects.toThrow();
  left.retire();
  other.assertCurrent();
  expect(right.signal.aborted).toBe(false);
});

it('does not sign a reply when the owner changed during selection without a notification', async () => {
  const f = fixture();
  const result = f.select();
  await Promise.resolve();
  const item = f.pending[0]!;
  item.resolve(item.reply);
  f.live.owner.dataOwnerId = 'new-owner';
  await expect(result).rejects.toThrow();
  f.detached();
});

it('rejects an already closed registration without leaving event listeners', () => {
  const f = setup();
  f.link.abort();
  expect(() => createSshRootSelectionCore(f.window, f.registration, f.live.hostId, f.ports)).toThrow();
  expect(f.window.eventNames()).toEqual([]);
  expect(f.changes.eventNames()).toEqual([]);
});

it('retires on registration disconnect before polling or receiving any change event', async () => {
  const f = fixture();
  const choice = await f.issue();
  f.link.abort();
  f.detached();
  expect(choice.assertCurrent).toThrow();
});
