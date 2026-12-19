import { describe, expect, it } from 'vitest';
import type { DesktopRelayHandoverStatus } from '../selfHostedRelayHandoverCore.js';
import {
  createSelfHostedRelayHostRoute,
  RELAY_HAND_BACK_ATTEMPTS,
  type RelayHostHandoverReply,
  type RelayHostHandoverRequest,
  type RelayRouteDocument,
} from '../selfHostedRelayHostRouteCore.js';

function document(id: string) {
  const life = new AbortController();
  return { id, signal: life.signal, close: () => life.abort() };
}

function harness() {
  const main = document('main');
  const s = {
    owner: 'owner-a' as string | null,
    port: 47820 as number | null,
    idle: true,
    supported: true,
    record: { status: 'none' } as DesktopRelayHandoverStatus,
    lockFree: true,
    takenBy: null as string | null,
    current: main as RelayRouteDocument | null,
    desktop: true,
    serial: 0,
    calls: [] as string[],
    changes: 0,
    later: 0,
    handOver: 'released' as 'released' | 'busy' | 'refused' | 'unconfirmed',
    onHandover: null as null | ((request: RelayHostHandoverRequest, doc: RelayRouteDocument) => Promise<RelayHostHandoverReply>),
    onState: null as null | (() => Promise<unknown>),
  };
  const phase = (value: 'stopping' | 'released' | 'host-running' | 'returned', handoverId: string) => {
    s.record = { status: 'record', handoverId, phase: value };
  };
  async function hostHandover(request: RelayHostHandoverRequest, doc: RelayRouteDocument): Promise<RelayHostHandoverReply> {
    s.calls.push(`host:${request.action}:${doc.id}`);
    if (s.onHandover) return s.onHandover(request, doc);
    const record = s.record;
    if (request.action === 'take-over') {
      if (record.status !== 'record' || record.phase !== 'released' || record.handoverId !== request.proof.handoverId) {
        return { status: 'not-released' };
      }
      s.takenBy = doc.id;
      phase('host-running', request.proof.handoverId);
      return { status: 'running', handoverId: request.proof.handoverId };
    }
    if (record.status !== 'record' || record.handoverId !== request.handoverId) return { status: 'not-found' };
    if (record.phase === 'host-running' && s.takenBy !== null && s.takenBy !== doc.id) return { status: 'not-found' };
    s.takenBy = null;
    phase('returned', request.handoverId);
    return { status: 'returned', handoverId: request.handoverId };
  }
  const route = createSelfHostedRelayHostRoute({
    owner: () => s.owner,
    handoverPort: () => (s.desktop ? s.port : null),
    idle: () => s.idle,
    async handOver(owner) {
      s.calls.push(`desktop:handover:${owner}`);
      const handoverId = `handover-${++s.serial}`;
      if (s.handOver === 'busy' || s.handOver === 'refused') return { status: s.handOver };
      s.desktop = false;
      if (s.handOver === 'unconfirmed') {
        phase('stopping', handoverId);
        return { status: 'unconfirmed', handoverId };
      }
      phase('released', handoverId);
      return { status: 'released', handoverId, owner, lockFile: 'lock', releasedAt: 1 };
    },
    handoverStatus: () => s.record,
    lockFree: () => s.lockFree,
    async reclaim(handoverId) {
      s.calls.push(`desktop:reclaim:${handoverId}`);
      const record = s.record;
      if (record.status === 'record' && (record.phase === 'released' || record.phase === 'host-running')) return 'not-returned';
      s.record = { status: 'none' };
      s.desktop = true;
      return 'resumed';
    },
    supported: async () => s.supported,
    currentDocument: () => s.current,
    async hostCommand(_raw, doc) {
      s.calls.push(`host:state:${doc.id}`);
      if (s.onState) return s.onState();
      return { state: { host: { running: true, error: null } } };
    },
    hostHandover,
    changed: () => { s.changes += 1; },
    later(run) {
      s.later += 1;
      queueMicrotask(run);
      return () => {};
    },
  });
  const local = (type: string) => async () => {
    s.calls.push(`desktop:${type}:${s.record.status === 'record' ? s.record.phase : 'none'}`);
    return { state: {} as never };
  };
  const send = (type: string, doc: RelayRouteDocument | null = main) => route.command({ type }, doc, local(type));
  return { s, main, route, send, phase };
}

describe('self-hosted relay route while Host may hold the relay', () => {
  it('hands an idle eligible relay to Host, answers state from Host and never runs a write until Desktop holds the relay again', async () => {
    const { s, main, route, send } = harness();
    expect(await route.attach(main)).toBe('held');
    expect(route.view()).toEqual({ running: true, error: null });
    expect(s.calls).toEqual(['desktop:handover:owner-a', 'host:take-over:main', 'host:state:main']);

    s.calls.length = 0;
    await send('state');
    expect(route.view()).toEqual({ running: true, error: null });
    await send('refresh-account-relays');
    await send('deployment-status');
    expect(s.calls).toEqual(['host:state:main', 'desktop:state:host-running', 'desktop:refresh-account-relays:host-running',
      'desktop:deployment-status:host-running']);

    s.calls.length = 0;
    await send('decide');
    expect(s.calls).toEqual(['host:hand-back:main', 'desktop:reclaim:handover-1', 'desktop:decide:none']);
    expect(route.view()).toBeNull();
    await send('state');
    expect(s.calls.at(-1)).toBe('desktop:state:none');
  });

  it('shares one hand-back between concurrent writes and keeps Desktop holding the relay until the next window attaches', async () => {
    const { s, main, route, send } = harness();
    await route.attach(main);
    s.calls.length = 0;
    await Promise.all([send('enable-host'), send('create-join-link'), send('deploy')]);
    expect(s.calls.filter(call => call.startsWith('host:hand-back'))).toHaveLength(1);
    expect(s.calls.filter(call => call.startsWith('desktop:reclaim'))).toHaveLength(1);
    expect(s.calls.filter(call => /^desktop:(enable-host|create-join-link|deploy):/.test(call)).every(call => call.endsWith(':none'))).toBe(true);
    expect(s.record).toEqual({ status: 'none' });

    const next = document('next');
    expect(await route.attach(next)).toBe('held');
    expect(s.calls.at(-1)).toBe('host:state:next');
  });

  it('falls back to the current window when the original document is gone and fails closed when Host never gives the relay back', async () => {
    const { s, route, send } = harness();
    const original = document('original');
    await route.attach(original);
    original.close();
    expect(route.view()).toBeNull();
    s.calls.length = 0;
    await expect(send('disable-host')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(s.calls.filter(call => call === 'host:hand-back:main')).toHaveLength(RELAY_HAND_BACK_ATTEMPTS);
    expect(s.calls.some(call => call.startsWith('desktop:disable-host'))).toBe(false);
    expect(s.record).toMatchObject({ phase: 'host-running' });

    s.takenBy = 'main';
    s.calls.length = 0;
    await send('disable-host');
    expect(s.calls).toEqual(['host:hand-back:main', 'desktop:reclaim:handover-1', 'desktop:disable-host:none']);
  });

  it('retries an unconfirmed hand-back, waits for the relay lock after Host returns it, and only then resumes Desktop', async () => {
    const { s, main, route, send } = harness();
    await route.attach(main);
    let failures = 2;
    s.onHandover = async () => {
      if (failures-- > 0) throw Object.assign(new Error('socket closed'), { code: 'HOST_UNAVAILABLE' });
      s.onHandover = null;
      s.lockFree = false;
      s.takenBy = null;
      s.record = { status: 'record', handoverId: 'handover-1', phase: 'returned' };
      queueMicrotask(() => { s.lockFree = true; });
      return { status: 'returned', handoverId: 'handover-1' };
    };
    s.calls.length = 0;
    await send('use-official');
    expect(s.calls.filter(call => call.startsWith('host:hand-back'))).toHaveLength(3);
    expect(s.later).toBe(2);
    expect(s.calls.slice(-2)).toEqual(['desktop:reclaim:handover-1', 'desktop:use-official:none']);
  });

  it('returns a relay Host refused or could not confirm taking over, and a Desktop handover that never sealed resumes on Desktop', async () => {
    for (const reply of [{ status: 'held' }, { status: 'failed', code: 'EADDRINUSE' }, 'throws'] as const) {
      const { s, main, route } = harness();
      s.onHandover = async request => {
        if (request.action === 'take-over') {
          if (reply === 'throws') throw Object.assign(new Error('lost'), { code: 'HOST_UNAVAILABLE' });
          return reply;
        }
        s.onHandover = null;
        s.record = { status: 'record', handoverId: request.handoverId, phase: 'returned' };
        return { status: 'returned', handoverId: request.handoverId };
      };
      expect(await route.attach(main)).toBe('skipped');
      expect(route.view()).toBeNull();
      expect(s.calls.slice(-2)).toEqual(['host:hand-back:main', 'desktop:reclaim:handover-1']);
      expect(s.record).toEqual({ status: 'none' });
      expect(s.desktop).toBe(true);
    }

    const { s, main, route, send } = harness();
    s.handOver = 'unconfirmed';
    expect(await route.attach(main)).toBe('skipped');
    expect(s.calls).toEqual(['desktop:handover:owner-a', 'desktop:reclaim:handover-1']);
    await send('state');
    expect(s.calls.at(-1)).toBe('desktop:state:none');
  });

  it('does not hand over a relay that is busy, not eligible, unsupported by Host, mid-handover or owned by nobody', async () => {
    const cases: Array<[string, (s: ReturnType<typeof harness>['s']) => void, string]> = [
      ['pairing', s => { s.idle = false; }, 'retry'],
      ['handover busy', s => { s.handOver = 'busy'; }, 'retry'],
      ['refused', s => { s.handOver = 'refused'; }, 'skipped'],
      ['open record', s => { s.record = { status: 'record', handoverId: 'old', phase: 'returned' }; }, 'retry'],
      ['unreadable record', s => { s.record = { status: 'unreadable' }; }, 'skipped'],
      ['agent-net or public', s => { s.port = null; }, 'skipped'],
      ['older Host', s => { s.supported = false; }, 'skipped'],
      ['signed out', s => { s.owner = null; }, 'skipped'],
    ];
    for (const [, arrange, outcome] of cases) {
      const { s, main, route } = harness();
      arrange(s);
      expect(await route.attach(main)).toBe(outcome);
      expect(s.calls.some(call => call.startsWith('host:take-over'))).toBe(false);
      expect(route.view()).toBeNull();
    }
  });

  it('a write already running keeps the next attach from handing the relay over', async () => {
    const { s, main, route } = harness();
    let finish!: () => void;
    const running = route.command({ type: 'enable-host' }, main, () => new Promise(resolve => {
      finish = () => resolve({ state: {} as never });
    }));
    await Promise.resolve();
    expect(await route.attach(main)).toBe('retry');
    finish();
    await running;
    expect(await route.attach(main)).toBe('held');
  });

  it('another account runs its own relay, and an account change during the hand-back never runs the write', async () => {
    const { s, main, route, send } = harness();
    await route.attach(main);

    const kept = s.record;
    s.owner = 'owner-b';
    s.record = { status: 'none' };
    expect(route.view()).toBeNull();
    s.calls.length = 0;
    await send('enable-host');
    expect(s.calls).toEqual(['desktop:enable-host:none']);

    s.owner = 'owner-a';
    s.record = kept;
    s.onHandover = async () => {
      s.owner = 'owner-b';
      s.record = { status: 'record', handoverId: 'handover-1', phase: 'returned' };
      return { status: 'returned', handoverId: 'handover-1' };
    };
    s.calls.length = 0;
    await expect(send('decide')).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(s.calls).toEqual(['host:hand-back:main']);
  });

  it('a Host that stops serving or vanishes while holding gives the relay back on the next state read, and if it cannot the read still answers with the relay not running', async () => {
    for (const lost of [async () => ({ state: { host: { running: false, error: 'START_FAILED' } } }),
      async () => { throw Object.assign(new Error('Host stopping'), { code: 'HOST_STOPPING' }); }]) {
      const { s, main, route, send } = harness();
      await route.attach(main);
      s.onState = lost;
      s.calls.length = 0;
      await send('state');
      expect(s.calls).toEqual(['host:state:main', 'host:hand-back:main', 'desktop:reclaim:handover-1', 'desktop:state:none']);
      expect(route.view()).toBeNull();
      expect(s.desktop).toBe(true);
    }

    const { s, main, route, send } = harness();
    await route.attach(main);
    s.onState = async () => { throw Object.assign(new Error('gone'), { code: 'HOST_UNAVAILABLE' }); };
    s.onHandover = async () => { throw Object.assign(new Error('gone'), { code: 'HOST_UNAVAILABLE' }); };
    s.calls.length = 0;
    const before = s.changes;
    await send('state');
    expect(s.calls.filter(call => call === 'host:hand-back:main')).toHaveLength(RELAY_HAND_BACK_ATTEMPTS);
    expect(s.calls.at(-1)).toBe('desktop:state:host-running');
    expect(route.view()).toEqual({ running: false, error: null });
    expect(s.changes).toBe(before + 1);
    s.calls.length = 0;
    await expect(send('disable-host')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(s.calls.some(call => call.startsWith('desktop:disable-host'))).toBe(false);
    expect(s.desktop).toBe(false);
  });

  it('after a Host restart under the same window, attaching again finds the new Host not serving, brings the relay back to Desktop and then hands it over afresh', async () => {
    const { s, main, route } = harness();
    expect(await route.attach(main)).toBe('held');
    s.calls.length = 0;
    expect(await route.attach(main)).toBe('held');
    expect(s.calls).toEqual(['host:state:main']);

    s.takenBy = null;
    s.onState = async () => ({ state: { host: { running: false, error: null } } });
    s.calls.length = 0;
    expect(await route.attach(main)).toBe('retry');
    expect(s.calls).toEqual(['host:state:main', 'host:hand-back:main', 'desktop:reclaim:handover-1']);
    expect(s.record).toEqual({ status: 'none' });
    expect(s.desktop).toBe(true);

    s.onState = null;
    s.calls.length = 0;
    expect(await route.attach(main)).toBe('held');
    expect(s.calls).toEqual(['desktop:handover:owner-a', 'host:take-over:main', 'host:state:main']);
  });

  it('a handover left open by a Host that died is returned on the next attach, and a take-over that cannot be returned keeps retrying instead of leaving the relay stopped', async () => {
    for (const left of ['released', 'host-running', 'returned'] as const) {
      const { s, main, route, phase } = harness();
      phase(left, 'stale-1');
      s.desktop = false;
      expect(await route.attach(main)).toBe('retry');
      expect(s.calls.filter(call => call.startsWith('desktop:reclaim'))).toEqual(['desktop:reclaim:stale-1']);
      expect(s.calls.some(call => call.startsWith('host:take-over'))).toBe(false);
      expect(s.record).toEqual({ status: 'none' });
      expect(s.desktop).toBe(true);
      expect(await route.attach(main)).toBe('held');
    }

    const { s, main, route } = harness();
    s.onHandover = async request => {
      if (request.action === 'take-over') return { status: 'held' };
      throw Object.assign(new Error('gone'), { code: 'HOST_UNAVAILABLE' });
    };
    expect(await route.attach(main)).toBe('retry');
    expect(s.record).toMatchObject({ phase: 'released' });
    expect(s.desktop).toBe(false);
    expect(s.calls.some(call => call.startsWith('desktop:reclaim'))).toBe(false);

    s.onHandover = null;
    s.calls.length = 0;
    expect(await route.attach(main)).toBe('retry');
    expect(s.calls).toEqual(['host:hand-back:main', 'desktop:reclaim:handover-1']);
    expect(s.desktop).toBe(true);
    expect(await route.attach(main)).toBe('held');
  });

  it('takes Host pushes only while it holds the relay, and on quit hands the relay back once without restarting Desktop', async () => {
    const { s, main, route } = harness();
    expect(route.receive({ host: { running: true, error: null } })).toBe(false);
    await route.attach(main);
    const before = s.changes;
    expect(route.receive({ host: { running: false, error: 'PORT_IN_USE' } })).toBe(true);
    expect(route.view()).toEqual({ running: false, error: 'PORT_IN_USE' });
    expect(route.receive({ host: 'bad' })).toBe(false);
    expect(s.changes).toBe(before + 1);

    s.calls.length = 0;
    await route.quit();
    expect(s.calls).toEqual(['host:hand-back:main']);
    expect(s.record).toMatchObject({ phase: 'returned' });
    expect(await route.attach(document('after-quit'))).toBe('skipped');
  });

  it('on quit with Host unreachable tries once and leaves the record for the next Desktop start', async () => {
    const { s, main, route } = harness();
    await route.attach(main);
    s.onHandover = async () => { throw Object.assign(new Error('gone'), { code: 'HOST_UNAVAILABLE' }); };
    s.calls.length = 0;
    await route.quit();
    expect(s.calls).toEqual(['host:hand-back:main']);
    expect(s.later).toBe(0);
    expect(s.record).toMatchObject({ phase: 'host-running' });
  });
});
