import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createPluginManagementClient, type PluginManagementInvoke } from '@/plugins/pluginManagementClient';
import { createPluginManagementController } from '@/plugins/pluginManagementController';
import { pluginOperationOpens } from '@/plugins/pluginOperationOpens';
import type { ManagedMarketDetail, ManagedPlugin, PluginManagementSnapshot } from '@/plugins/pluginManagementTypes';

vi.mock('expo-crypto', () => ({ randomUUID: () => 'operation-1' }));

const manifest = { schemaVersion: 3 as const, id: 'demo', name: 'Demo', version: '2', kind: 'chip' };
const detail: ManagedMarketDetail = { pluginId: 'market/demo', ghostId: 'demo', namespace: null, name: 'Demo',
  description: null, author: null, scope: 'public', organizationId: null, defaultInstall: false,
  releaseId: 'release-2', version: '2', publishedAt: '', icon: null, installState: 'not-installed',
  enabled: null, sourceType: 'server', sourceMarketName: null, manifest };
const installed: ManagedPlugin = { instanceKey: '_root__demo', namespace: null, manifest,
  enabled: true, approval: { state: 'approved', revision: '12345678-1234-4123-8123-123456789abc' } };
const capability = { protocolVersion: 1, collections: [{ id: 'plugins', actions: [{ id: 'management:snapshot', label: 'Manage' }] }] };

type Cause = 'setup' | 'result' | 'change' | 'reconnect';
interface Read { cause: Cause; afterResult: boolean; release: (ok: boolean) => void; done: boolean; snapshot: PluginManagementSnapshot }
function world(operationId = 'operation-1') {
  let committed = false, resultKnown = false, cause: Cause = 'setup', begins = 0;
  let beginReply: ((ok: boolean) => void) | undefined;
  const reads: Read[] = [];
  const facts = (tag: string): PluginManagementSnapshot => ({ version: 1, ghosts: committed ? [installed] : [],
    market: { items: committed ? [{ ...detail, installState: 'installed', installedOperationId: operationId, installedOperationAttribution: 'self' }] : [],
      unavailableReason: null, customSourceNames: [tag], unavailableCustomSourceNames: [] } });
  const origin = (snapshot: PluginManagementSnapshot | null) => {
    const tag = snapshot?.market.customSourceNames[0];
    return tag?.startsWith('read-') ? reads[Number(tag.slice(5))] : undefined;
  };
  const invoke = (async (_id: string, channel: string, args?: unknown[], options?: { preSend?: () => void; onRequestWritten?: () => void }) => {
    options?.preSend?.();
    options?.onRequestWritten?.();
    if (channel.endsWith(':manifest')) return capability;
    const request = args?.[0] as { actionId: string; input?: Record<string, unknown> };
    if (request.actionId === 'management:market-detail') return { effects: [], result: detail };
    if (request.actionId === 'management:begin') {
      begins += 1; committed = true;
      const ok = await new Promise<boolean>((resolve) => { beginReply = resolve; });
      if (!ok) throw new Error('[TIMEOUT] remote invoke timed out');
      return { effects: [], result: { operationId, phase: 'succeeded' } };
    }
    if (request.actionId === 'management:operation') return { effects: [], result: { operationId, phase: committed ? 'succeeded' : 'running' } };
    if (request.actionId === 'management:snapshot' && request.input?.read === 'capabilities') return { effects: [], result: { catalogPaging: true } };
    if (request.actionId !== 'management:snapshot') throw new Error('unexpected ' + request.actionId);
    if (!committed) return { effects: [], result: facts('setup') };
    const snapshot = facts('read-' + reads.length);
    const read = { cause, afterResult: resultKnown, done: false, snapshot } as Read;
    reads.push(read);
    const ok = await new Promise<boolean>((resolve) => { read.release = resolve; });
    read.done = true;
    if (!ok) throw new Error('[TIMEOUT] remote invoke timed out');
    return { effects: [], result: snapshot };
  }) as unknown as PluginManagementInvoke;
  const client = createPluginManagementClient({ deviceId: 'host-1', invoke });
  return {
    client, reads, origin, begins: () => begins,
    setCause: (next: Cause) => { cause = next; },
    markResultKnown: () => { resultKnown = true; },
    replyBegin: (ok: boolean) => { const reply = beginReply; beginReply = undefined; reply?.(ok); },
    releaseReads: (of: Cause, ok: boolean) => { for (const read of reads) if (read.cause === of && !read.done) read.release(ok); },
  };
}
const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };
const controllers: Array<ReturnType<typeof createPluginManagementController>> = [];
beforeEach(() => { setMobileAuthOwner('owner'); });
afterEach(() => { controllers.forEach((value) => value.dispose()); controllers.length = 0; });

type Step = 'result' | 'readback' | 'changeSent' | 'changeBack' | 'offline' | 'online' | 'onlineBack';
const perms = <T,>(items: T[]): T[][] => items.length <= 1 ? [items]
  : items.flatMap((first, index) => perms([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [first, ...rest]));
const legal = (order: Step[]) => {
  const at = (step: Step) => order.indexOf(step);
  const before = (a: Step, b: Step) => at(a) < 0 || at(b) < 0 || at(a) < at(b);
  return before('result', 'readback') && before('changeSent', 'changeBack') && before('offline', 'online') && before('online', 'onlineBack');
};
const sets: Step[][] = [['result', 'readback'], ['result', 'readback', 'changeSent', 'changeBack'],
  ['result', 'readback', 'offline', 'online', 'onlineBack'], ['result', 'readback', 'changeSent', 'changeBack', 'offline', 'online', 'onlineBack']];
const orders = sets.flatMap((set) => perms(set).filter(legal));
const cases = orders.flatMap((order) => [true, false].map((readbackOk) => [order.join(' → ') + (readbackOk ? '' : ' (its read times out)'), order, readbackOk] as const));

describe("a success's read settles only on a snapshot read after the result (maintainer review 03:52)", () => {
  it('has the orders the maintainer reproduced among them', () => {
    expect(cases.length).toBe(2 * (1 + 6 + 10 + 210));
    expect(cases.some(([, order, ok]) => !ok && order.join() === 'result,offline,readback,online,onlineBack')).toBe(true);
    expect(cases.some(([, order, ok]) => ok && order.join() === 'result,changeSent,readback,changeBack')).toBe(true);
    expect(cases.some(([, order]) => order.join() === 'changeSent,result,readback,changeBack')).toBe(true);
  });
  it.each(cases)('%s', async (_label, order, readbackOk) => {
    const w = world();
    const c = createPluginManagementController(w.client, { createOperationId: () => 'operation-1',
      scheduler: { set: () => undefined, clear: () => undefined } });
    controllers.push(c);
    await c.refresh();
    void c.install(detail);
    await flush();
    expect(w.begins()).toBe(1);
    const check = () => {
      const state = c.getState();
      if (state.finalReadback !== 'read') return;
      const read = w.origin(state.snapshot);
      expect(read?.afterResult).toBe(true);
      expect(pluginOperationOpens({ operationId: 'operation-1', entry: 'market-install', who: {}, detail },
        { ghosts: state.snapshot!.ghosts, market: state.snapshot!.market.items })).toEqual({ open: true, instanceKey: '_root__demo' });
    };
    for (const step of order) {
      switch (step) {
        case 'result':
          if (!['succeeded', 'failed', 'cancelled'].includes(c.getState().outcome)) w.markResultKnown();
          w.setCause('result'); w.replyBegin(true); break;
        case 'readback': w.releaseReads('result', readbackOk); break;
        case 'changeSent': w.setCause('change'); void c.refresh(); break;
        case 'changeBack': w.releaseReads('change', true); break;
        case 'offline': c.setOnline(false); break;
        case 'online': w.setCause('reconnect'); if (c.getState().outcome === 'unknown') w.markResultKnown(); c.setOnline(true); break;
        case 'onlineBack': w.releaseReads('reconnect', true); break;
      }
      await flush();
      check();
    }
    expect(c.getState().outcome).toBe('succeeded');
    expect(c.getState().finalReadback).not.toBe('pending');
    expect(c.getState().finalReadback).toBeDefined();
    w.setCause('change'); void c.refresh();
    await flush();
    w.releaseReads('change', true);
    await flush();
    check();
    expect(c.getState().finalReadback).toBe('read');
    expect(w.begins()).toBe(1);
  });

  it('a second install after the first one failed to read starts its read state over', async () => {
    const w = world();
    const c = createPluginManagementController(w.client, { createOperationId: () => 'operation-1',
      scheduler: { set: () => undefined, clear: () => undefined } });
    controllers.push(c);
    await c.refresh();
    void c.install(detail);
    await flush();
    w.markResultKnown(); w.setCause('result'); w.replyBegin(true);
    await flush();
    w.releaseReads('result', false);
    await flush();
    expect(c.getState().finalReadback).toBe('failed');
    w.setCause('change'); void c.refresh();
    await flush();
    void c.install(detail);
    await flush();
    expect(c.getState()).toMatchObject({ finalReadback: undefined });
    w.releaseReads('change', true);
    await flush();
    expect(c.getState().finalReadback).toBeUndefined();
  });
});

describe('a result that crossed a connection change', () => {
  const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
  function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((yes) => { resolve = yes; }); return { promise, resolve }; }
  it('Allow is out; the app is away for a moment and the lookup on return says running; Allow\'s own reply then says succeeded: the read after the result lands', async () => {
    setMobileAuthOwner('owner');
    const before: ManagedPlugin = { ...installed, manifest: { ...manifest, version: '1' } };
    const update = { ...detail, installState: 'update-available' as const, enabled: true };
    let updated = false, snapshots = 0;
    const answer = deferred<unknown>(), lookups: Array<ReturnType<typeof deferred<unknown>>> = [];
    const facts = (): PluginManagementSnapshot => ({ version: 1, ghosts: [updated ? installed : before],
      market: { items: [{ ...update, installState: updated ? 'installed' : 'update-available',
        ...(updated ? { installedOperationId: 'operation-1', installedOperationAttribution: 'self' as const } : {}) }],
        unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] } });
    const invoke = (async (_id: string, channel: string, args?: unknown[], options?: { preSend?: () => void; onRequestWritten?: () => void }) => {
      options?.preSend?.(); options?.onRequestWritten?.();
      if (channel.endsWith(':manifest')) return capability;
      const request = args?.[0] as { actionId: string };
      const result = await (async () => {
        switch (request.actionId) {
          case 'management:snapshot': snapshots += 1; return facts();
          case 'management:market-detail': return update;
          case 'management:begin': return { operationId: 'operation-1', phase: 'confirmation', consent: { requestId: 'consent-1', initiator: 'user', origin: 'market',
            facts: { kind: 'update', ghostId: 'demo', name: 'Demo', version: '2', previousVersion: '1', added: [], removed: [], unchangedCount: 0, builtinOauthClientChanged: false } } };
          case 'management:answer': return answer.promise;
          case 'management:operation': { const lookup = deferred<unknown>(); lookups.push(lookup); return lookup.promise; }
          default: throw new Error('unexpected ' + request.actionId);
        }
      })();
      return { effects: [], result };
    }) as unknown as PluginManagementInvoke;
    const c = createPluginManagementController(createPluginManagementClient({ deviceId: 'host-1', invoke }),
      { createOperationId: () => 'operation-1', scheduler: { set: () => 1, clear: () => undefined } });
    try {
      await c.refresh();
      void c.install(update, before);
      await flush();
      expect(c.getState().outcome).toBe('confirmation');
      void c.answer(true);
      await flush();
      c.setOnline(false); c.setOnline(true);
      await flush();
      lookups[0].resolve({ operationId: 'operation-1', phase: 'running' });
      await flush();
      expect(c.getState().outcome).toBe('running');
      updated = true;
      const read = snapshots;
      answer.resolve({ operationId: 'operation-1', phase: 'succeeded' });
      await flush();
      expect(c.getState().outcome).toBe('succeeded');
      expect(snapshots - read).toBe(1);
      expect({ finalReadback: c.getState().finalReadback, version: c.getState().snapshot?.ghosts[0]?.manifest.version })
        .toEqual({ finalReadback: 'read', version: '2' });
    } finally { c.dispose(); }
  });
  const needsUi = { instanceKey: '_root__demo', namespace: null, enabled: true,
    approval: { state: 'approved', revision: '12345678-1234-4123-8123-123456789abc' },
    manifest: { schemaVersion: 3, id: 'demo', name: 'Demo', version: '1', kind: 'chip', tools: [{ name: 'run' }],
      mcpApps: { ui: { resources: [{ uri: 'ui://run', file: 'page.html' }], tools: { run: {} } } } } };
  const itemA = { instanceKey: '_root__demo', name: 'Demo', approvalToken: 'approved:12345678-1234-4123-8123-123456789abc' };
  const itemB = { instanceKey: '_root__other', name: 'Other', approvalToken: 'approved:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
  it.each([['control: no connection change', false], ['the app was away for a moment while begin was out', true]] as const)(
    'the chat\'s page approval succeeds, its read fails, a display read sent just before names another pending plugin; %s: that prompt is recovered and the error is said', async (_name, blip) => {
      setMobileAuthOwner('owner');
      let beginReply: (() => void) | undefined, failSnapshot = false;
      const invoke = (async (_id: string, channel: string, args?: unknown[], options?: { preSend?: () => void; onRequestWritten?: () => void }) => {
        options?.preSend?.(); options?.onRequestWritten?.();
        if (channel.endsWith(':manifest')) return capability;
        const request = args?.[0] as { actionId: string };
        if (request.actionId === 'management:snapshot') {
          if (failSnapshot) throw new Error('[TIMEOUT] remote invoke timed out');
          return { effects: [], result: { version: 1, ghosts: [needsUi], uiCapabilityApproval: true,
            market: { items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] } } };
        }
        if (request.actionId === 'management:begin') { await new Promise<void>((resolve) => { beginReply = resolve; });
          return { effects: [], result: { operationId: 'operation-1', phase: 'succeeded' } }; }
        if (request.actionId === 'management:operation') return new Promise(() => undefined);
        throw new Error('unexpected ' + request.actionId);
      }) as unknown as PluginManagementInvoke;
      const displays: Array<(value: unknown) => void> = [];
      const c = createPluginManagementController(createPluginManagementClient({ deviceId: 'host-1', invoke }), {
        readDisplay: () => new Promise((resolve) => { displays.push(resolve as (value: unknown) => void); }) as never,
        createOperationId: () => 'operation-1', scheduler: { set: () => undefined, clear: () => undefined } });
      try {
        void c.refresh(); await flush();
        displays[0]({ capability: 'supported', snapshot: null, uiConsent: { version: 1, uiCapabilityApproval: true, item: itemA } }); await flush();
        void c.approveUiFromConsent(itemA as never); await flush();
        expect(beginReply).toBeDefined();
        if (blip) { c.setOnline(false); c.setOnline(true); await flush(); }
        void c.refresh(); await flush();
        failSnapshot = true;
        beginReply!(); await flush();
        displays.at(-1)!({ capability: 'supported', snapshot: null, uiConsent: { version: 1, uiCapabilityApproval: true, item: itemB } }); await flush();
        expect(c.getState()).toMatchObject({ outcome: 'succeeded', finalReadback: 'failed' });
        expect({ prompt: c.getState().uiConsent?.item?.instanceKey, errorCode: c.getState().errorCode })
          .toEqual({ prompt: itemB.instanceKey, errorCode: 'TIMEOUT' });
      } finally { c.dispose(); }
    });
});
