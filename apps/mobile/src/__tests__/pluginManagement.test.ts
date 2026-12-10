// @vitest-environment jsdom
import { CONSENT_FADE_HEIGHT, consentSummaryFadeAllowed, isPinnedHighRiskPermission, PINNED_HIGH_RISK_MIN_HEIGHT, planConsentSheet, pluginConsentPresentation } from '@/plugins/pluginConsentPresentation';
import { DeviceLinkError, sharedTaskHostPeer, providerShareHostPeer } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createPluginManagementClient, type PluginManagementInvoke } from '@/plugins/pluginManagementClient';
import { createPluginPromptReads } from '@/plugins/pluginPromptReads';
import { pluginUiApprovalNotice } from '@/plugins/pluginUiApprovalNotice';
import { PluginPromptReadsProvider, usePluginPromptReads } from '@/plugins/PluginPromptReadsContext';
import { createPluginManagementController, nextDetachedStep } from '@/plugins/pluginManagementController';
import { invokeSendEvidence } from '@/device-link/invokeSendEvidence';
import { pluginMarketIncomplete, pluginOperationOpens } from '@/plugins/pluginOperationOpens';
import { CONTRACT_OFFICIAL_SAMPLE_TEXT, CONTRACT_OFFICIAL_SAMPLES, CONTRACT_SAMPLE_OPERATION_ID, CONTRACT_SAMPLES, HOST_INSTALL_SITUATIONS, hostInstallFacts, secondShapes, type HostInstallSituation } from './hostPluginInstallFacts';
import { declaredPluginConsent, declaredTaskCardConsent, pluginConsentAllowance } from '@/plugins/pluginConsentAllowance';
import { isBoundedPluginResponse, parsePluginManagementDetail, parsePluginManagementReceipt,
  parsePluginManagementSnapshot, marketItemMatchesPlugin, pluginNeedsUiApproval, type ManagedPlugin,
  parsePluginUiConsent, pluginApprovalToken, samePluginMarketSourceIdentity, isPluginMarketSourceIdentity, type ManagedMarketDetail, type PluginManagementReceipt, type PluginManagementSnapshot } from '@/plugins/pluginManagementTypes';
import { createPluginManagementSlot, pluginManagementSlotFor, pluginOperationHold } from '@/plugins/pluginManagementSlot';
import { parsePluginMarketPage, pluginMarketFacts, pluginMarketFilterCount, pluginMarketIconUri, pluginMarketShowsCommunityNotice, pluginMarketSourceUnverified,
  pluginMarketSubtitle } from '@/plugins/pluginMarketCatalog';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('expo-crypto', () => ({ randomUUID: () => 'operation-1' }));
const appState = vi.hoisted(() => ({ currentState: 'active', listeners: new Set<(state: string) => void>() }));
const promptLink = vi.hoisted(() => ({ invoke: vi.fn(), connectionEpoch: 0, presenceVersion: 0,
  status: 'online', onRemoteResourceChanged: vi.fn(() => () => undefined), getSubscriptionIdentity: vi.fn(() => 0) }));
vi.mock('react-native', () => ({ AppState: {
  get currentState() { return appState.currentState; },
  addEventListener: (_event: string, listener: (state: string) => void) => {
    appState.listeners.add(listener); return { remove: () => appState.listeners.delete(listener) };
  },
} }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => promptLink }));
vi.mock('@/device-link/revokedDevicesStore', () => ({ useRevokedDevices: () => null }));

import { SLOT_WHO, capability, confirmation, controller, controllers, deferred, detail, eventually, host, manifest, plugin, receipt, shownCancel, snapshot, uiConfirmation, type Envelope } from './pluginManagementFixtures';
beforeEach(() => { setMobileAuthOwner('owner'); });
afterEach(() => { controllers.forEach((value) => value.dispose()); controllers.length = 0; vi.useRealTimers(); });

describe('mobile management contract', () => {
  it.each([JSON.parse('{"__proto__":{}}'), { constructor: {} }, { value: Infinity }, new Date(),
    { value: 'x'.repeat(8_000_001) }, Array(50_001).fill(null)])('rejects non-JSON or oversized Host declarations', (value) => {
    expect(isBoundedPluginResponse(value)).toBe(false);
  });
  it('bounds recursion and validates receipt identity and permission facts', () => {
    let deep: unknown = null; for (let i = 0; i < 25; i++) deep = { child: deep };
    expect(isBoundedPluginResponse(deep)).toBe(false);
    expect(() => parsePluginManagementReceipt(receipt(), 'different-operation')).toThrow('INVALID_RESPONSE');
    expect(() => parsePluginManagementReceipt({ ...confirmation(), consent: { ...confirmation().consent,
      facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '2', permissions: [{ key: 'fs' }] } } }, 'operation-1')).toThrow('INVALID_RESPONSE');
  });
  it('keeps accepting a Cindy identity permission item that carries receiving hosts as string arguments', () => {
    const identity = { key: 'network:secret:cindy_identity:oidc-token', kind: 'network', labelKey: 'networkSecretOrganizationIdentity',
      labelArgs: { name: 'Cindy Identity', hosts: 'a.x.test, b.x.test' }, detailKey: 'networkSecretOrganizationIdentityDetail',
      detail: 'a.x.test\nb.x.test' };
    const parsed = parsePluginManagementReceipt({ ...confirmation(), consent: { ...confirmation().consent,
      facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '2', permissions: [identity] } } }, 'operation-1');
    expect(parsed.consent?.facts).toMatchObject({ permissions: [identity] });
    expect(() => parsePluginManagementReceipt({ ...confirmation(), consent: { ...confirmation().consent,
      facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '2',
        permissions: [{ ...identity, labelArgs: { ...identity.labelArgs, hosts: ['a.x.test'] } }] } } }, 'operation-1')).toThrow('INVALID_RESPONSE');
  });
  it('continues reading snapshots and details with additional package metadata', () => {
    const extended = { ...detail, sizeBytes: 1200 };
    const value = snapshot();
    expect(parsePluginManagementSnapshot({ ...value, market: { ...value.market, items: [extended] } })
      .market.items[0]).toMatchObject(detail);
    expect(parsePluginManagementDetail(extended)).toMatchObject(detail);
  });
  it('accepts catalog pages and details carrying the newer optional market fields', () => {
    const id = 'DemoGitMarketSource001';
    const updates = [{ version: '2', publishedAt: '2026-11-20T08:00:00.000Z', releaseNotes: 'Faster sync' },
      { version: '1', publishedAt: '2026-10-01T08:00:00.000Z', releaseNotes: '' }];
    expect(parsePluginManagementDetail({ ...detail, sizeBytes: 1200, sortValue: 42, updates })).toMatchObject(detail);
    const page = parsePluginMarketPage({ items: [{ ...detail, sizeBytes: 1200, sortValue: 'trending' }], nextCursor: null });
    expect(page.items[0]).toMatchObject({ pluginId: detail.pluginId, releaseId: detail.releaseId });
    const custom = parsePluginMarketPage({ items: [{ ...detail, sourceType: 'git-market', sourceMarketName: 'Acme', sizeBytes: 1,
      sourceIdentity: { kind: 'git', repository: 'github.com/a/b', sourceId: id, sizeBytes: 1 } }] }).items[0]!;
    expect(custom).not.toHaveProperty('sourceIdentity');
  });
  it('keeps namespace missing distinct from root, and removes Host-local icon lookup keys', () => {
    const legacy = { ...plugin }; delete legacy.namespace;
    const parsed = parsePluginManagementSnapshot({ ...snapshot([legacy]), market: { ...snapshot().market,
      items: [{ ...detail, customIconKey: 'target-only' }] } });
    expect(Object.hasOwn(parsed.ghosts[0], 'namespace')).toBe(false);
    expect(parsed.market.items[0]).not.toHaveProperty('customIconKey');
    expect(marketItemMatchesPlugin(detail, legacy)).toBe(false);
    expect(marketItemMatchesPlugin(detail, { ...plugin, namespace: 'enterprise' })).toBe(false);
    expect(() => parsePluginManagementSnapshot(snapshot([{ ...plugin, approval: { state: 'approved', revision: 'bad' } }]))).toThrow('INVALID_RESPONSE');
    expect(() => parsePluginManagementDetail({ ...detail, manifest: { ...manifest, id: 'other' } })).toThrow('INVALID_RESPONSE');
  });
  it('uses only the exact physical key for legacy namespace matches, never a same-named organization instance', () => {
    const legacyItem = { ...detail }; delete legacyItem.namespace;
    expect(marketItemMatchesPlugin(legacyItem, { ...plugin, instanceKey: 'demo' })).toBe(true);
    for (const instanceKey of ['enterprise__demo', '_root__demo', 'demo-enterprise']) {
      expect(marketItemMatchesPlugin(legacyItem, { ...plugin, instanceKey, namespace: 'enterprise' })).toBe(false);
    }
    const legacyPlugin = { ...plugin }; delete legacyPlugin.namespace;
    expect(marketItemMatchesPlugin(detail, legacyPlugin)).toBe(false);
  });
  it('detects an old Host without hiding transient or malformed discovery errors', async () => {
    const invoke = vi.fn().mockResolvedValueOnce({ collections: [{ id: 'plugins' }] })
      .mockRejectedValueOnce(Object.assign(new Error('blocked'), { code: 'CHANNEL_NOT_ALLOWED' }))
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ collections: 'invalid' });
    const client = createPluginManagementClient({ invoke, deviceId: 'host-1' });
    await expect(client.capability()).resolves.toBe('unsupported');
    await expect(client.capability()).resolves.toBe('unsupported');
    await expect(client.capability()).rejects.toThrow('offline');
    await expect(client.capability()).rejects.toThrow('INVALID_RESPONSE');
  });
  it('binds upgrades to release, physical instance, and approval; custom install also retains the full manifest', async () => {
    const h = host();
    await h.client.begin({ operationId: 'operation-1', kind: 'install', detail, installed: plugin });
    expect(h.requests[0]).toMatchObject({ resourceRef: { id: plugin.instanceKey }, input: {
      expectedReleaseId: 'release-2', expectedInstalledApproval: `approved:${(plugin.approval as { revision: string }).revision}` } });
    expect(h.requests[0].input).not.toHaveProperty('expectedManifest');
    const custom = { ...detail, sourceType: 'git-market' as const, sourceMarketName: 'Custom', manifest: { ...manifest, extension: { keep: true } } };
    await h.client.begin({ operationId: 'operation-1', kind: 'install', detail: custom, installed: plugin });
    expect(h.requests[1].input.expectedManifest).toEqual(custom.manifest);
    expect(h.requests[1].input).not.toHaveProperty('allowSourceReplacement');
  });
  it('rejects source conflicts and byte-oversized custom install before sending', async () => {
    const h = host();
    expect(() => h.client.begin({ operationId: 'operation-1', kind: 'install', detail: { ...detail, installState: 'conflict' }, installed: plugin })).toThrow('PLUGIN_INSTALL_CHANGED');
    await expect(h.client.begin({ operationId: 'operation-1', kind: 'install', installed: plugin, detail: {
      ...detail, sourceType: 'local-market', manifest: { ...manifest, large: '汉'.repeat(25_000) } } })).rejects.toThrow('INPUT_TOO_LARGE');
    expect(h.requests).toHaveLength(0);
  });
  it.each(['target', 'account'] as const)('fences queued writes and late reads after changing %s', async (change) => {
    let active = true;
    const pending = deferred<unknown>();
    let preSend!: () => void;
    const invoke = vi.fn(async (_d, _c, _a, opts) => { preSend = opts!.preSend!; return pending.promise; }) as PluginManagementInvoke;
    const client = createPluginManagementClient({ invoke, deviceId: 'host-1', isCurrent: () => active });
    const request = client.begin({ operationId: 'operation-1', kind: 'uninstall', installed: plugin });
    if (change === 'target') active = false; else setMobileAuthOwner('replacement');
    expect(() => preSend()).toThrow('PLUGIN_MANAGEMENT_STALE');
    pending.resolve({ effects: [], result: receipt('succeeded') });
    await expect(request).rejects.toMatchObject({ message: 'PLUGIN_MANAGEMENT_STALE', outcomeUnknown: true });
  });
});

describe('what counts as written', () => {
  const uninstall = (client: ReturnType<typeof createPluginManagementClient>) => client.begin({ operationId: 'operation-1', kind: 'uninstall', installed: plugin });
  const handshakeTimeout = () => { const error = new DeviceLinkError('INVOKE_TIMEOUT', 'no link-accept after the handshake was written'); error.inFlight = true; return error; };
  it.each([
    ['refused at the entry check', 'entry', false],
    ['refused at the last check before the write (it was never written)', 'dequeue', false],
    ['expired before the first write (BACKPRESSURE, not in flight)', 'expired', false],
    ['failed in the link handshake after the handshake was written (in flight, but not this request)', 'handshake', false],
    ['failed with no evidence either way (a transport that reports nothing)', 'silent', true],
    ['written, then the reply was lost (in flight)', 'lost', true],
    ['written, then refused at a later check (a resend after the first write)', 'resend', true],
  ] as const)('classifies a write %s', async (_name, end, unknown) => {
    let active = true;
    const invoke = vi.fn(async (_d, _c, _a, opts) => {
      if (end === 'entry') active = false;
      opts!.preSend!();
      if (end === 'handshake') { opts!.onNotSent!(); throw handshakeTimeout(); }
      if (end === 'silent') throw new Error('transport failed');
      if (end === 'dequeue') active = false;
      opts!.preSend!();
      if (end === 'expired') { const error = new DeviceLinkError('BACKPRESSURE', 'expired before socket write'); error.inFlight = false; opts!.onNotSent!(); throw error; }
      opts!.onRequestWritten!();
      if (end === 'resend') { active = false; opts!.preSend!(); }
      const error = new DeviceLinkError('INVOKE_TIMEOUT', 'no reply after first socket write'); error.inFlight = true; throw error;
    }) as PluginManagementInvoke;
    const client = createPluginManagementClient({ invoke, deviceId: 'host-1', isCurrent: () => active });
    await expect(uninstall(client)).rejects.toMatchObject({ outcomeUnknown: unknown });
  });
  it('classifies an answer from the transport, never from a passing check or a handshake', async () => {
    let active = true;
    const refused = vi.fn(async (_d, _c, _a, opts) => { opts!.preSend!(); active = false; opts!.preSend!(); }) as PluginManagementInvoke;
    await expect(createPluginManagementClient({ invoke: refused, deviceId: 'host-1', isCurrent: () => active })
      .answer('operation-1', 'consent-1', true)).rejects.toMatchObject({ outcomeUnknown: false });
    const handshake = vi.fn(async (_d, _c, _a, opts) => { opts!.preSend!(); opts!.onNotSent!(); throw handshakeTimeout(); }) as PluginManagementInvoke;
    await expect(createPluginManagementClient({ invoke: handshake, deviceId: 'host-1' })
      .answer('operation-1', 'consent-1', true)).rejects.toMatchObject({ outcomeUnknown: false });
    const lost = vi.fn(async (_d, _c, _a, opts) => { opts!.preSend!(); opts!.preSend!(); opts!.onRequestWritten!();
      const error = new DeviceLinkError('INVOKE_TIMEOUT', 'lost'); error.inFlight = true; throw error; }) as PluginManagementInvoke;
    await expect(createPluginManagementClient({ invoke: lost, deviceId: 'host-1' }).answer('operation-1', 'consent-1', true))
      .rejects.toMatchObject({ outcomeUnknown: true });
    const replied = vi.fn(async (_d, _c, _a, opts) => { opts!.preSend!(); opts!.preSend!(); opts!.onRequestWritten!(); return { effects: [], result: receipt('running') }; }) as PluginManagementInvoke;
    await expect(createPluginManagementClient({ invoke: replied, deviceId: 'host-1' }).answer('operation-1', 'consent-1', true))
      .resolves.toMatchObject({ phase: 'running' });
  });
});

describe('a queued operation stopped before it was written', () => {
  it('fails, frees the management slot and is never looked up or sent again', async () => {
    let facts = snapshot();
    let hold: Promise<void> | undefined;
    let release!: () => void;
    const requests: Envelope[] = [];
    const invoke = vi.fn(async (_id: string, channel: string, args?: unknown[], options?: { preSend?: () => void; onRequestWritten?: () => void; onNotSent?: () => void }) => {
      options?.preSend?.();
      const request = args?.[0] as Envelope;
      if (!channel.endsWith(':manifest') && request.actionId === 'management:begin' && hold) await hold;
      options?.preSend?.();
      options?.onRequestWritten?.();
      if (channel.endsWith(':manifest')) return capability;
      requests.push(request);
      if (request.actionId === 'management:snapshot') return { effects: [], result: facts };
      if (request.actionId === 'management:operation') throw Object.assign(new Error('forgotten'), { code: 'NOT_FOUND' });
      return { effects: [], result: receipt('succeeded') };
    }) as unknown as PluginManagementInvoke;
    const c = controller(createPluginManagementClient({ deviceId: 'host-1', invoke }));
    await c.refresh();
    hold = new Promise((resolve) => { release = resolve; });
    const disabling = c.setEnabled(plugin, false);
    await eventually(() => expect(c.getState()).toMatchObject({ busy: true, outcome: 'running', operationId: 'operation-1' }));
    facts = snapshot([]);
    await c.refresh();
    release();
    await disabling;
    expect(requests.filter((r) => r.actionId === 'management:begin')).toHaveLength(0);
    expect(c.getState()).toMatchObject({ busy: false, outcome: 'failed', errorCode: 'PLUGIN_MANAGEMENT_STALE' });
    await c.reconcile();
    expect(requests.filter((r) => r.actionId === 'management:operation')).toHaveLength(0);
    hold = undefined;
    facts = snapshot();
    await c.refresh();
    await c.setEnabled(plugin, false);
    expect(requests.filter((r) => r.actionId === 'management:begin')).toHaveLength(1);
    expect(c.getState()).toMatchObject({ busy: false, outcome: 'succeeded' });
  });
});

describe('offline and reconnect between enqueue, dequeue, write and reply', () => {
  type Target = 'begin' | 'answer' | 'cancel';
  type Step = 'offline' | 'online' | 'dequeue' | 'reply' | 'query';
  const lost = () => { const error = new DeviceLinkError('INVOKE_TIMEOUT', 'no reply after first socket write'); error.inFlight = true; return error; };
  const notFound = () => Object.assign(new Error('forgotten'), { code: 'NOT_FOUND' });
  const orderings = (items: Step[]): Step[][] => items.length <= 1 ? [items]
    : items.flatMap((first, index) => orderings([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [first, ...rest]));
  const at = (order: Step[], step: Step) => order.indexOf(step);
  const refusedOrders = orderings(['offline', 'online', 'dequeue', 'query'])
    .filter((o) => at(o, 'offline') < at(o, 'dequeue') && at(o, 'offline') < at(o, 'online') && at(o, 'online') < at(o, 'query'));
  const writtenOrders = orderings(['reply', 'offline', 'online', 'query'])
    .filter((o) => at(o, 'offline') < at(o, 'online') && at(o, 'online') < at(o, 'query')).map((o): Step[] => ['dequeue', ...o]);
  function rig(target: Target, lookup: () => unknown) {
    const written: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    const gate = (name: string) => { if (!gates.has(name)) gates.set(name, deferred<void>()); return gates.get(name)!; };
    let holding = false;
    const invoke = vi.fn(async (_id: string, channel: string, args?: unknown[], options?: { preSend?: () => void; onRequestWritten?: () => void; onNotSent?: () => void }) => {
      options?.preSend?.();
      const request = args?.[0] as Envelope | undefined;
      const held = holding && request?.actionId === `management:${target}`;
      const query = holding && request?.actionId === 'management:operation';
      if (held) await gate('dequeue').promise;
      options?.preSend?.();
      options?.onRequestWritten?.();
      if (channel.endsWith(':manifest')) return capability;
      written.push(request!.actionId);
      if (held) { await gate('reply').promise; throw lost(); }
      if (query) { await gate('query').promise; return { effects: [], result: lookup() }; }
      if (request!.actionId === 'management:snapshot') return { effects: [], result: snapshot() };
      if (request!.actionId === 'management:market-detail') return { effects: [], result: detail };
      if (request!.actionId === 'management:begin') return { effects: [], result: target === 'answer' || target === 'cancel' ? confirmation() : receipt('succeeded') };
      if (request!.actionId === 'management:cancel') return { effects: [], result: receipt('cancelled') };
      return { effects: [], result: receipt('succeeded') };
    }) as unknown as PluginManagementInvoke;
    const c = createPluginManagementController(createPluginManagementClient({ deviceId: 'host-1', invoke }),
      { createOperationId: () => 'operation-1', pollIntervalMs: 60_000 });
    controllers.push(c);
    const flush = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
    const run = async (order: Step[]) => {
      for (const step of order) {
        if (step === 'offline') c.setOnline(false);
        else if (step === 'online') c.setOnline(true);
        else if (step === 'dequeue') gate('dequeue').resolve();
        else if (step === 'reply') gate('reply').resolve();
        else gate('query').resolve();
        await flush();
      }
    };
    return { c, written, run, hold: (value: boolean) => { holding = value; }, flush,
      count: (action: string) => written.filter((id) => id === `management:${action}`).length };
  }
  const begins = [
    ['disable', (c: ReturnType<typeof createPluginManagementController>) => c.setEnabled(plugin, false)],
    ['uninstall', (c: ReturnType<typeof createPluginManagementController>) => c.uninstall(plugin)],
    ['update', (c: ReturnType<typeof createPluginManagementController>) => c.install(detail, plugin)],
  ] as const;
  describe.each(begins)('begin (%s)', (_kind, startOperation) => {
    it.each(refusedOrders.map((o) => [o.join(' → '), o] as const))('never written: %s', async (_label, order) => {
      const r = rig('begin', () => { throw notFound(); });
      await r.c.refresh();
      r.hold(true);
      void startOperation(r.c);
      await r.flush();
      await r.run(order);
      expect(r.count('begin')).toBe(0);
      expect(r.c.getState()).toMatchObject({ outcome: 'failed', busy: false });
      r.hold(false);
      await startOperation(r.c);
      expect(r.count('begin')).toBe(1);
      expect(r.c.getState().outcome).toBe('succeeded');
    });
    it.each(writtenOrders.map((o) => [o.join(' → '), o] as const))('written, reply lost: %s', async (_label, order) => {
      const r = rig('begin', () => { throw notFound(); });
      await r.c.refresh();
      r.hold(true);
      void startOperation(r.c);
      await r.flush();
      await r.run(order);
      expect(r.count('begin')).toBe(1);
      expect(r.c.getState()).toMatchObject({ outcome: 'unknown', operationId: 'operation-1' });
      await startOperation(r.c);
      expect(r.count('begin')).toBe(1);
      expect(r.count('operation')).toBeGreaterThan(0);
    });
  });
  describe('answer', () => {
    it.each(refusedOrders.map((o) => [o.join(' → '), o] as const))('never written: %s', async (_label, order) => {
      const r = rig('answer', () => confirmation());
      await r.c.refresh(); await r.c.install(detail, plugin);
      expect(r.c.getState().outcome).toBe('confirmation');
      r.hold(true);
      void r.c.answer(true);
      await r.flush();
      await r.run(order);
      expect(r.count('answer')).toBe(0);
      expect(r.c.getState()).toMatchObject({ outcome: 'confirmation', busy: false });
      r.hold(false);
      await r.c.answer(true);
      expect(r.count('answer')).toBe(1);
      expect(r.c.getState().outcome).toBe('succeeded');
    });
    it.each(writtenOrders.map((o) => [o.join(' → '), o] as const))('written, reply lost: %s', async (_label, order) => {
      const r = rig('answer', () => receipt('running'));
      await r.c.refresh(); await r.c.install(detail, plugin);
      r.hold(true);
      void r.c.answer(true);
      await r.flush();
      await r.run(order);
      expect(r.count('answer')).toBe(1);
      expect(r.c.getState()).toMatchObject({ outcome: 'running', busy: false });
    });
  });
  describe('cancel', () => {
    it.each(refusedOrders.map((o) => [o.join(' → '), o] as const))('never written: %s', async (_label, order) => {
      const r = rig('cancel', () => confirmation());
      await r.c.refresh(); await r.c.uninstall(plugin);
      expect(r.c.getState().outcome).toBe('confirmation');
      r.hold(true);
      void shownCancel(r.c);
      await r.flush();
      await r.run(order);
      expect(r.count('cancel')).toBe(0);
      expect(r.c.getState()).toMatchObject({ outcome: 'confirmation', busy: false });
      expect(r.c.cancelPhase()).toBe('over');
    });
    it.each(writtenOrders.map((o) => [o.join(' → '), o] as const))('written, reply lost: %s', async (_label, order) => {
      const r = rig('cancel', () => receipt('cancelled'));
      await r.c.refresh(); await r.c.uninstall(plugin);
      r.hold(true);
      void shownCancel(r.c);
      await r.flush();
      await r.run(order);
      expect(r.count('cancel')).toBe(1);
      expect(r.c.getState()).toMatchObject({ outcome: 'cancelled', busy: false });
    });
  });
});

describe('busy belongs to one request; one answer per consent', () => {
  type Pending = { kind: 'answer' | 'operation' | 'cancel'; confirmed?: boolean; stage: 'queued' | 'written'; epoch: number;
    dequeue(): void; deliver?(): void; reply?(): void; lose(): void };
  const lostError = () => { const error = new DeviceLinkError('INVOKE_TIMEOUT', 'no reply after first socket write'); error.inFlight = true; return error; };
  function rig() {
    const host = { phase: 'confirmation' as 'confirmation' | 'running' | 'succeeded' | 'cancelled', answersWritten: 0 };
    const hostReceipt = (): PluginManagementReceipt => host.phase === 'confirmation' ? confirmation() : receipt(host.phase);
    const pending: Pending[] = [];
    let connection = 0;
    const settle = (item: Pending) => { const index = pending.indexOf(item); if (index >= 0) pending.splice(index, 1); };
    const apply = (item: Pending) => {
      if (item.kind === 'answer' && host.phase === 'confirmation') host.phase = item.confirmed ? 'running' : 'cancelled';
      if (item.kind === 'cancel' && (host.phase === 'confirmation' || host.phase === 'running')) host.phase = 'cancelled';
    };
    const ends: Array<{ action: string; written: number; notSent: number; answered: boolean; failed: boolean }> = [];
    const transport = (async (_id: string, channel: string, args?: unknown[], options?: { preSend?: () => void; onRequestWritten?: () => void }) => {
      options?.preSend?.();
      const request = args?.[0] as Envelope | undefined;
      const action = request?.actionId;
      if (action !== 'management:answer' && action !== 'management:operation' && action !== 'management:cancel') {
        options?.preSend?.(); options?.onRequestWritten?.();
        if (channel.endsWith(':manifest')) return capability;
        if (action === 'management:snapshot') return { effects: [], result: snapshot() };
        if (action === 'management:market-detail') return { effects: [], result: detail };
        if (action === 'management:begin') return { effects: [], result: confirmation() };
        throw new Error('unexpected ' + action);
      }
      return new Promise((resolve, reject) => {
        const item: Pending = { kind: action === 'management:answer' ? 'answer' : action === 'management:cancel' ? 'cancel' : 'operation',
          stage: 'queued', epoch: connection,
          confirmed: (request!.input as { confirmed?: boolean }).confirmed,
          dequeue: () => {
            try { options?.preSend?.(); } catch (error) { settle(item); reject(error); return; }
            options?.onRequestWritten?.();
            item.stage = 'written';
            if (item.kind === 'answer') host.answersWritten += 1;
            else { const captured = hostReceipt(); if (host.phase === 'running') host.phase = 'succeeded';
              item.reply = () => { settle(item); resolve({ effects: [], result: captured }); }; }
          },
          deliver: () => {
            settle(item);
            apply(item);
            resolve({ effects: [], result: hostReceipt() });
          },
          lose: () => {
            settle(item);
            apply(item);
            reject(lostError());
          },
        };
        pending.push(item);
      });
    });
    const invoke = (async (id: string, channel: string, args?: unknown[], options?: { preSend?: () => void; onRequestWritten?: () => void; onNotSent?: () => void }) => {
      const end = { action: (args?.[0] as Envelope | undefined)?.actionId ?? channel, written: 0, notSent: 0, answered: false, failed: false };
      ends.push(end);
      const evidence = invokeSendEvidence({
        onRequestWritten: () => { end.written += 1; options?.onRequestWritten?.(); },
        onNotSent: () => { end.notSent += 1; options?.onNotSent?.(); },
      });
      try {
        const result = await evidence.viaTransport(() => transport(id, channel, args, { preSend: options?.preSend, onRequestWritten: evidence.onRequestWritten }));
        end.answered = true;
        return result;
      } catch (error) { end.failed = true; evidence.failed(); throw error; }
    }) as unknown as PluginManagementInvoke;
    const c = createPluginManagementController(createPluginManagementClient({ deviceId: 'host-1', invoke }),
      { createOperationId: () => 'operation-1', pollIntervalMs: 3_600_000 });
    controllers.push(c);
    return { c, host, pending, ends, toggle: () => { connection += 1; }, connection: () => connection };
  }
  const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
  type Event = string;
  async function replay(events: Event[]) {
    const r = rig();
    await r.c.refresh(); await r.c.install(detail, plugin);
    expect(r.c.getState().outcome).toBe('confirmation');
    let hostPhaseShown = false, violation: string | null = null, offline = 0, online = 0, taps = 0, checks = 0, cancels = 0;
    const tappable = () => { const st = r.c.getState(); return st.outcome === 'confirmation' && st.online && !st.busy && !st.answerHeld; };
    const check = (step: string) => {
      const st = r.c.getState();
      const answering = r.pending.some((item) => item.kind === 'answer');
      if (tappable() && (answering || r.host.answersWritten > 0)) violation ??= `① tappable while an answer is in flight or written (${step})`;
      if (tappable() && r.host.phase !== 'confirmation' && r.pending.length === 0) violation ??= `④ consent tappable after the Host moved on (${step})`;
      if (r.host.answersWritten > 1) violation ??= `② ${r.host.answersWritten} answers written (${step})`;
      if (r.pending.filter((item) => item.kind === 'operation' && item.epoch === r.connection()).length > 1) violation ??= `③ two lookups in flight (${step})`;
      if (st.outcome === 'running' || st.outcome === 'succeeded' || st.outcome === 'cancelled') hostPhaseShown = true;
      if (hostPhaseShown && st.outcome === 'confirmation') violation ??= `④ consent reopened (${step})`;
      if (st.busy && r.pending.length === 0) violation ??= `⑤ busy with nothing in flight (${step})`;
      for (const end of r.ends) {
        if (end.written > 1 || end.notSent > 1 || (end.written && end.notSent)) violation ??= `⑥ ${end.action} reported written ${end.written}, not sent ${end.notSent} (${step})`;
        if (end.failed && !end.answered && end.written + end.notSent !== 1) violation ??= `⑥ ${end.action} failed in no class (${step})`;
      }
      if (st.outcome === 'unknown' && !r.ends.some((end) => end.action !== 'management:operation' && end.written > 0))
        violation ??= `⑥ unknown with no mutation written (${step})`;
    };
    const enabled = (): Event[] => {
      const st = r.c.getState(), list: Event[] = [];
      if (st.online && offline === 0) list.push('offline');
      if (!st.online && online === 0) list.push('online');
      if (tappable() && taps < 2) list.push('allow', 'reject');
      if (st.outcome === 'unknown' && st.online && !st.busy && checks < 2) list.push('check');
      if (cancels === 0 && st.online && st.operationId && !['succeeded', 'cancelled', 'failed'].includes(st.outcome)) list.push('cancel');
      r.pending.forEach((item, index) => {
        if (item.stage === 'queued') list.push(`dequeue#${index}`);
        else { if (item.kind === 'operation') list.push(`reply#${index}`); else list.push(`deliver#${index}`); list.push(`lose#${index}`); }
      });
      return list;
    };
    for (const event of events) {
      const [name, at] = event.split('#');
      const item = at !== undefined ? r.pending[Number(at)] : undefined;
      if (name === 'offline') { offline += 1; r.toggle(); r.c.setOnline(false); }
      else if (name === 'online') { online += 1; r.toggle(); r.c.setOnline(true); }
      else if (name === 'allow' || name === 'reject') { taps += 1; void r.c.answer(name === 'allow'); }
      else if (name === 'check') { checks += 1; void r.c.reconcile(); }
      else if (name === 'cancel') { cancels += 1; void shownCancel(r.c); }
      else if (name === 'dequeue') item!.dequeue();
      else if (name === 'deliver') item!.deliver!();
      else if (name === 'reply') item!.reply!();
      else item!.lose();
      await flush();
      check(events.join(' → '));
    }
    return { violation, next: enabled() };
  }
  it('keeps the invariants after every step of every reachable sequence', async () => {
    const violations = new Set<string>();
    let paths = 0;
    const explore = async (events: Event[]): Promise<void> => {
      const { violation, next } = await replay(events);
      if (violation) { violations.add(violation); return; }
      if (!next.length || events.length >= 7) { paths += 1; return; }
      for (const event of next) await explore([...events, event]);
    };
    await explore([]);
    expect([...violations].slice(0, 10)).toEqual([]);
    expect(paths).toBeGreaterThan(100);
  }, 120_000);
  it('keeps a consent unanswerable while an old Reject is queued, then lets exactly one answer through', async () => {
    const r = rig();
    await r.c.refresh(); await r.c.install(detail, plugin);
    void r.c.answer(false); await flush();
    r.toggle(); r.c.setOnline(false); await flush();
    r.toggle(); r.c.setOnline(true); await flush();
    const lookup = r.pending.find((item) => item.kind === 'operation')!;
    lookup.dequeue(); await flush(); lookup.reply!(); await flush();
    expect(r.c.getState()).toMatchObject({ outcome: 'confirmation', answerHeld: 'consent-1' });
    void r.c.answer(true); await flush();
    expect(r.pending.filter((item) => item.kind === 'answer')).toHaveLength(1);
    r.pending.find((item) => item.kind === 'answer')!.dequeue(); await flush();
    expect(r.c.getState()).toMatchObject({ outcome: 'confirmation', busy: false, answerHeld: null });
    void r.c.answer(true); await flush();
    const allow = r.pending.find((item) => item.kind === 'answer')!;
    allow.dequeue(); await flush();
    expect(r.c.getState()).toMatchObject({ busy: true, answerHeld: 'consent-1' });
    void r.c.answer(false); await flush();
    expect(r.host.answersWritten).toBe(1);
    allow.deliver!(); await flush();
    expect(r.c.getState()).toMatchObject({ busy: false, outcome: 'running' });
  });
  it('keeps the reconnect lookup holding busy when an old cancel is stopped at its last check', async () => {
    const r = rig();
    await r.c.refresh(); await r.c.install(detail, plugin);
    void shownCancel(r.c); await flush();
    r.toggle(); r.c.setOnline(false); await flush();
    r.toggle(); r.c.setOnline(true); await flush();
    const lookups = () => r.pending.filter((item) => item.kind === 'operation');
    expect(lookups()).toHaveLength(1);
    const old = r.pending.find((item) => item.kind === 'cancel');
    old?.dequeue(); await flush();
    expect(r.c.getState().busy).toBe(true);
    await r.c.reconcile(); await flush();
    expect(lookups()).toHaveLength(1);
  });
});


describe('page management slot', () => {
  it('lets only the holder release it, once, and refuses a second taker', () => {
    const slot = createPluginManagementSlot();
    const first = slot.tryAcquire('update', SLOT_WHO)!;
    expect(slot.tryAcquire('market-install', SLOT_WHO)).toBeNull();
    expect(slot.tryAcquire('update', SLOT_WHO)).toBeNull();
    expect(slot.release({ id: first.id + 1, entry: 'update', who: SLOT_WHO })).toBe(false);
    expect(slot.holds(first)).toBe(true);
    expect(slot.release(first)).toBe(true);
    const second = slot.tryAcquire('enable', SLOT_WHO)!;
    expect(slot.release(first)).toBe(false);
    expect(slot.holder('host-1')).toBe(second);
  });
  it('keeps a later holder when the controller of an earlier one goes after the entry already released it', async () => {
    const slot = createPluginManagementSlot();
    const requests: string[] = [];
    const invoke = (async (_id: string, channel: string, args?: unknown[], options?: { preSend?: () => void; onRequestWritten?: () => void; onNotSent?: () => void }) => {
      options?.preSend?.(); options?.onRequestWritten?.();
      if (channel.endsWith(':manifest')) return capability;
      const action = (args?.[0] as Envelope).actionId.replace('management:', '');
      requests.push(action);
      if (action === 'snapshot') return { effects: [], result: snapshot() };
      if (action === 'market-detail') return { effects: [], result: detail };
      return new Promise(() => {});
    }) as unknown as PluginManagementInvoke;
    const c = createPluginManagementController(createPluginManagementClient({ deviceId: 'host-1', invoke }), { createOperationId: () => 'operation-1' });
    controllers.push(c);
    await c.refresh();
    const first = slot.tryAcquire('market-install', SLOT_WHO)!;
    void c.install(detail, plugin, pluginOperationHold(slot, first));
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(requests).toContain('begin');
    slot.release(first);
    const second = slot.tryAcquire('update', SLOT_WHO)!;
    c.dispose();
    expect(slot.holder('host-1')).toBe(second);
  });
  it('gives the next account a free slot, and releases the previous account\'s', async () => {
    const owner = getMobileAuthOwner();
    const previous = pluginManagementSlotFor(owner);
    const invoke = (async (_id: string, channel: string, args?: unknown[], options?: { preSend?: () => void; onRequestWritten?: () => void; onNotSent?: () => void }) => {
      options?.preSend?.(); options?.onRequestWritten?.();
      if (channel.endsWith(':manifest')) return capability;
      const action = (args?.[0] as Envelope).actionId.replace('management:', '');
      if (action === 'snapshot') return { effects: [], result: snapshot() };
      if (action === 'market-detail') return { effects: [], result: detail };
      return begin.promise;
    }) as unknown as PluginManagementInvoke;
    const begin = deferred<unknown>();
    const c = createPluginManagementController(createPluginManagementClient({ deviceId: 'host-1', invoke,
      isCurrent: () => isMobileAuthOwnerCurrent(owner) }), { createOperationId: () => 'operation-1' });
    controllers.push(c);
    await c.refresh();
    const token = previous.tryAcquire('update', SLOT_WHO)!;
    void c.install(detail, plugin, pluginOperationHold(previous, token));
    for (let i = 0; i < 50; i++) await Promise.resolve();
    setMobileAuthOwner('another-account-for-slot');
    try {
      expect(pluginManagementSlotFor().holder('host-1')).toBeNull();
      expect(previous.holder('host-1')).not.toBeNull();
      begin.resolve({ effects: [], result: receipt('running') });
      for (let i = 0; i < 50; i++) await Promise.resolve();
      expect(previous.holder('host-1')).toBeNull();
    } finally { setMobileAuthOwner(owner.accountId || null); }
  });
});

describe('mobile management transactions', () => {
  it('submits only the active consent request and preserves Host failure receipts', async () => {
    const h = host((r) => r.actionId === 'management:begin' ? confirmation() : { ...receipt('failed'), errorCode: 'PACKAGE_CHANGED' });
    const c = controller(h.client); await c.refresh(); await c.install(detail, plugin); await c.answer(true);
    expect(c.getState()).toMatchObject({ outcome: 'failed', errorCode: 'PACKAGE_CHANGED', busy: false });
    expect(h.requests.find((r) => r.actionId === 'management:answer')?.input).toEqual({
      operationId: 'operation-1', requestId: 'consent-1', confirmed: true,
    });
  });
  it('keeps a second target independent when the first target has an unknown write result', async () => {
    const first = host(() => { throw new Error('timeout'); });
    const second = host(() => receipt('succeeded'));
    const one = controller(first.client);
    const two = controller(createPluginManagementClient({ deviceId: 'host-2', invoke: second.invoke }));
    await Promise.all([one.refresh(), two.refresh()]);
    await one.uninstall(plugin); await two.setEnabled(plugin, false);
    expect(one.getState().outcome).toBe('unknown');
    expect(two.getState().outcome).toBe('succeeded');
  });
  it('queries the original operation after a lost begin response and never replays it, even when Host forgot the receipt', async () => {
    let missing = false;
    const h = host((request) => {
      if (request.actionId === 'management:begin') throw new Error('timeout');
      if (missing) throw Object.assign(new Error('forgotten'), { code: 'NOT_FOUND' });
      return receipt('succeeded');
    });
    const c = controller(h.client); await c.refresh(); await c.uninstall(plugin);
    expect(c.getState()).toMatchObject({ outcome: 'unknown', operationId: 'operation-1', busy: false });
    missing = true; await c.reconcile();
    expect(c.getState()).toMatchObject({ outcome: 'unknown', errorCode: 'NOT_FOUND' });
    await c.uninstall(plugin);
    missing = false; await c.reconcile();
    expect(c.getState().outcome).toBe('succeeded');
    expect(h.requests.filter((r) => r.actionId === 'management:begin')).toHaveLength(1);
  });
  it('refreshes before mutation and rejects a replaced install or changed release', async () => {
    const h = host(); const c = controller(h.client); await c.refresh();
    h.setFacts(snapshot([{ ...plugin, approval: { state: 'approved', revision: 'aaaaaaaa-1234-4123-8123-123456789abc' } }]));
    await c.uninstall(plugin);
    expect(c.getState()).toMatchObject({ outcome: 'failed', errorCode: 'PLUGIN_INSTALL_CHANGED' });
    await c.install({ ...detail, releaseId: 'old-release' }, plugin);
    expect(c.getState().errorCode).toBe('PLUGIN_RELEASE_CHANGED');
    expect(h.requests.some((r) => r.actionId === 'management:begin')).toBe(false);
  });
  it('requires the original installed generation again before accepting permission consent', async () => {
    const h = host(() => confirmation()); const c = controller(h.client); await c.refresh(); await c.install(detail, plugin);
    expect(c.getState().outcome).toBe('confirmation');
    h.setFacts(snapshot([{ ...plugin, approval: { state: 'invalid' } }]));
    await c.answer(true);
    expect(c.getState()).toMatchObject({ outcome: 'confirmation', busy: false, errorCode: 'PLUGIN_INSTALL_CHANGED' });
    expect(h.requests.some((r) => r.actionId === 'management:answer')).toBe(false);
  });
  it('sends no cancel while the operation runs without a consent, so a committed result stands', async () => {
    const begin = deferred<PluginManagementReceipt>();
    const h = host((r) => r.actionId === 'management:begin' ? begin.promise : receipt('succeeded'));
    const c = controller(h.client); await c.refresh();
    const start = c.uninstall(plugin);
    await eventually(() => expect(c.getState().operationId).toBe('operation-1'));
    await shownCancel(c); begin.resolve(receipt('running')); await start;
    expect(c.getState().outcome).toBe('running');
    await c.reconcile();
    expect(c.getState().outcome).toBe('succeeded');
    expect(h.requests.some((r) => r.actionId === 'management:cancel')).toBe(false);
  });
  it('writes no cancel for a begin still queued (no consent shown yet), and leaves the begin as it was', async () => {
    const queued = deferred<unknown>(); let preSend!: () => void;
    const h = host();
    const invoke = (async (d, channel, args, opts) => {
      if ((args?.[0] as Envelope)?.actionId === 'management:begin') { preSend = opts!.preSend!; return queued.promise; }
      return h.invoke(d, channel, args, opts);
    }) as PluginManagementInvoke;
    const c = controller(createPluginManagementClient({ invoke, deviceId: 'host-1' })); await c.refresh();
    const start = c.uninstall(plugin);
    await eventually(() => expect(preSend).toBeTypeOf('function'));
    await shownCancel(c);
    expect(() => preSend()).not.toThrow();
    queued.resolve({ effects: [], result: receipt('succeeded') }); await start;
    expect(c.getState()).toMatchObject({ outcome: 'succeeded', busy: false });
    expect(h.requests.some((r) => r.actionId === 'management:cancel')).toBe(false);
  });
  it.each(['begin', 'answer', 'cancel'] as const)('permanently fences queued %s across offline and online epochs', async (action) => {
    const queued = deferred<unknown>(); let preSend!: () => void;
    const h = host((r) => action === 'answer' || r.actionId === 'management:begin' ? confirmation() : receipt());
    const invoke = (async (d, channel, args, opts) => {
      if ((args?.[0] as Envelope)?.actionId === `management:${action}`) { preSend = opts!.preSend!; return queued.promise; }
      return h.invoke(d, channel, args, opts);
    }) as PluginManagementInvoke;
    const c = controller(createPluginManagementClient({ invoke, deviceId: 'host-1' })); await c.refresh();
    let pending: Promise<void>;
    if (action === 'begin') pending = c.install(detail, plugin);
    else { await c.install(detail, plugin); pending = action === 'answer' ? c.answer(true) : shownCancel(c); }
    await eventually(() => expect(preSend).toBeTypeOf('function'));
    c.setOnline(false); c.setOnline(true);
    await eventually(() => expect(c.getState().busy).toBe(false));
    expect(c.getState().online).toBe(true);
    let refusal: unknown;
    try { preSend(); } catch (error) { refusal = error; }
    expect(refusal).toMatchObject({ message: 'PLUGIN_MANAGEMENT_STALE' });
    const recoveredOutcome = c.getState().outcome;
    queued.reject(refusal); await pending;
    expect(c.getState().outcome).toBe(action === 'begin' ? 'failed' : recoveredOutcome);
    expect(h.requests.some((r) => r.actionId === `management:${action}`)).toBe(false);
  });
  it.each([['running', () => receipt()], ['a consent', () => confirmation()]] as const)(
    'writes nothing when disposed with an operation in %s', async (_name, begin) => {
      const h = host((r) => r.actionId === 'management:begin' ? begin() : receipt());
      const c = controller(createPluginManagementClient({ invoke: h.invoke, deviceId: 'original-host' }));
      await c.refresh(); await c.uninstall(plugin);
      const before = h.requests.length;
      c.dispose();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(h.requests.slice(before)).toEqual([]);
    });
  it('ignores late offline results and reconnects by operation lookup, with no write replay', async () => {
    const begin = deferred<PluginManagementReceipt>();
    const h = host((r) => r.actionId === 'management:begin' ? begin.promise : receipt('cancelled'));
    const c = controller(h.client); await c.refresh(); const start = c.uninstall(plugin);
    await eventually(() => expect(c.getState().operationId).toBe('operation-1'));
    c.setOnline(false); begin.resolve(receipt('succeeded')); await start;
    expect(c.getState()).toMatchObject({ online: false, outcome: 'succeeded' });
    c.setOnline(true);
    await eventually(() => expect(c.getState().busy).toBe(false));
    expect(c.getState().outcome).toBe('succeeded');
    expect(h.requests.filter((r) => r.actionId === 'management:begin')).toHaveLength(1);
  });
  it('polls only running receipts, stops at confirmation, and clears account data on owner switch', async () => {
    vi.useFakeTimers();
    const h = host((r) => r.actionId === 'management:operation' ? confirmation() : receipt());
    const c = controller(h.client); await c.refresh(); await c.setEnabled(plugin, false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(c.getState().outcome).toBe('confirmation');
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.requests.filter((r) => r.actionId === 'management:operation')).toHaveLength(1);
    const oldOwner = getMobileAuthOwner(); setMobileAuthOwner('new-owner');
    expect(getMobileAuthOwner().generation).not.toBe(oldOwner.generation);
    expect(c.getState()).toMatchObject({ snapshot: null, operationId: null, receipt: null });
    await c.answer(true);
    expect(h.requests.some((r) => r.actionId === 'management:answer')).toBe(false);
  });
});

describe('mobile plugin market', () => {
  const fresh: ManagedMarketDetail = { ...detail, installState: 'not-installed', enabled: null };
  it('installs a plugin the computer does not have yet: begin without an instance, consent, then the new instance is read back', async () => {
    const installedNow = { ...plugin, manifest };
    const h = host((request) => {
      if (request.actionId === 'management:begin') return { ...confirmation(), consent: { ...confirmation().consent!,
        facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: fresh.version, permissions: [] } } };
      h.setFacts(snapshot([installedNow]));
      return receipt('succeeded');
    }, fresh);
    h.setFacts(snapshot([]));
    const c = controller(h.client); await c.refresh();
    await c.install(fresh);
    expect(c.getState().outcome).toBe('confirmation');
    const begin = h.requests.find((r) => r.actionId === 'management:begin')!;
    expect(begin.resourceRef).toBeUndefined();
    expect(begin.input).toEqual({ operationId: 'operation-1', kind: 'install', pluginId: 'market/demo', expectedReleaseId: 'release-2' });
    await c.answer(true);
    expect(c.getState()).toMatchObject({ outcome: 'succeeded', busy: false });
    expect(c.getState().snapshot?.ghosts.map((g) => g.instanceKey)).toEqual([plugin.instanceKey]);
    expect(h.requests.filter((r) => r.actionId === 'management:begin')).toHaveLength(1);
  });
  it('accepts an older paging Host page with optional fields missing and degrades unknown publisher labels', () => {
    const page = parsePluginMarketPage({ items: [{ ...fresh, publisherKind: 'partner', customIconKey: 'target-only' }] });
    expect(page).toMatchObject({ nextCursor: null, counts: null, organizationAccessError: null, unavailableReason: null,
      customSourceNames: [], unavailableCustomSourceNames: [] });
    expect(page.items[0]).not.toHaveProperty('publisherKind');
    expect(page.items[0]).not.toHaveProperty('customIconKey');
    expect(page.items[0]).not.toHaveProperty('manifest');
    expect(parsePluginMarketPage({ items: [{ ...fresh, publisherKind: 'official' }], nextCursor: 'next',
      counts: { all: 3, public: 2, organization: 0, personal: 0, custom: 1, official: 1 } })).toMatchObject({
      nextCursor: 'next', counts: { all: 3, official: 1 }, items: [{ publisherKind: 'official' }] });
  });
  it('counts plugins the organization added together with its own in the team filter', () => {
    const counts = { all: 4, public: 3, organization: 1, personal: 0, custom: 0 };
    const withAdded = parsePluginMarketPage({ items: [], counts: { ...counts, organizationAdopted: 2 } }).counts;
    expect(withAdded).toEqual({ ...counts, organizationAdopted: 2 });
    expect(pluginMarketFilterCount(withAdded, 'organization')).toBe(3);
    expect(pluginMarketFilterCount(withAdded, 'all')).toBe(4);
    const older = parsePluginMarketPage({ items: [], counts }).counts;
    expect(older).not.toHaveProperty('organizationAdopted');
    expect(pluginMarketFilterCount(older, 'organization')).toBe(1);
    expect(pluginMarketFilterCount(null, 'organization')).toBeUndefined();
    for (const organizationAdopted of [-1, 1.5, '1', 4])
      expect(() => parsePluginMarketPage({ items: [], counts: { ...counts, organizationAdopted } })).toThrow('INVALID_RESPONSE');
  });
  it.each([
    ['too many items', { items: Array(101).fill(fresh) }],
    ['oversized cursor', { items: [], nextCursor: 'x'.repeat(2049) }],
    ['non-string cursor', { items: [], nextCursor: 5 }],
    ['counts that do not add up', { items: [], counts: { all: 3, public: 1, organization: 0, personal: 0, custom: 0 } }],
    ['publisher subsets larger than public', { items: [], counts: { all: 1, public: 1, organization: 0, personal: 0, custom: 0, official: 1, community: 1 } }],
    ['a malformed item', { items: [{ ...fresh, releaseId: '' }] }],
  ])('rejects a market page with %s', (_name, value) => {
    expect(() => parsePluginMarketPage(value)).toThrow('INVALID_RESPONSE');
  });
  it('sends one bounded catalog query and treats only INVALID_PARAMS as an older Host', async () => {
    const inputs: unknown[] = [];
    let capabilities: () => unknown = () => ({ catalogPaging: true });
    const invoke = vi.fn(async (_id: string, _channel: string, args?: unknown[]) => {
      const input = (args?.[0] as Envelope).input;
      inputs.push(input);
      return { effects: [], result: input.read === 'capabilities' ? capabilities() : { items: [fresh], nextCursor: null } };
    }) as unknown as PluginManagementInvoke;
    const client = createPluginManagementClient({ deviceId: 'host-1', invoke });
    await expect(client.catalog({ query: ' cal ', scope: 'public', limit: 100, excludeInstalled: true, counts: false }))
      .resolves.toMatchObject({ items: [{ pluginId: 'market/demo' }] });
    expect(inputs.at(-1)).toEqual({ read: 'catalog', query: { query: 'cal', scope: 'public', limit: 100, excludeInstalled: true, counts: false } });
    await expect(client.catalog({ query: 'x'.repeat(101) })).rejects.toThrow('INVALID_INPUT');
    expect(inputs).toHaveLength(1);
    await expect(client.catalogPaging()).resolves.toBe(true);
    capabilities = () => { throw Object.assign(new Error('old'), { code: 'INVALID_PARAMS' }); };
    await expect(client.catalogPaging()).resolves.toBe(false);
    capabilities = () => { throw new Error('[INVALID_PARAMS] Invalid plugin management request'); };
    await expect(client.catalogPaging()).resolves.toBe(false);
    capabilities = () => { throw Object.assign(new Error('offline'), { code: 'TIMEOUT' }); };
    await expect(client.catalogPaging()).rejects.toThrow('TIMEOUT');
  });
  it.each([
    ['https://cdn.example.test/icon.png', '2099-01-01T00:00:00.000Z', true],
    ['http://cdn.example.test/icon.png', '2099-01-01T00:00:00.000Z', false],
    ['https://cdn.example.test/icon.png', '2000-01-01T00:00:00.000Z', false],
    ['not a url', '2099-01-01T00:00:00.000Z', false],
  ])('loads only unexpired HTTPS icons (%s, %s)', (url, expiresAt, loads) => {
    const icon = { mimeType: 'image/png', sha256: 'a'.repeat(64), sizeBytes: 10, url, expiresAt };
    expect(pluginMarketIconUri({ icon })).toBe(loads ? url : undefined);
  });
});

describe('interactive page capability approval', () => {
  it.each(['approve-ui', 'defer-ui'] as const)('requires advertised support before %s and binds the revision and consent version', async (kind) => {
    const h = host(() => receipt('succeeded'));
    const c = controller(h.client);
    await c.refresh();
    const start = () => kind === 'approve-ui' ? c.approveUi(plugin) : c.deferUi(plugin);
    await start();
    expect(c.getState()).toMatchObject({ outcome: 'failed', errorCode: 'PLUGIN_UI_APPROVAL_UNSUPPORTED' });
    expect(h.requests.some((r) => r.actionId === 'management:begin')).toBe(false);
    h.setFacts({ ...snapshot(), uiCapabilityApproval: true });
    await start();
    expect(h.requests.find((r) => r.actionId === 'management:begin')).toMatchObject({
      resourceRef: { id: plugin.instanceKey }, input: { kind, uiConsentVersion: 1,
        expectedInstalledApproval: 'approved:12345678-1234-4123-8123-123456789abc' },
    });
    expect(c.getState().outcome).toBe('succeeded');
  });
  it.each([false, true])('only marks generic install consent when the Host advertises UI approval (%s)', async (supported) => {
    const h = host(() => receipt('succeeded'));
    h.setFacts({ ...snapshot(), ...(supported ? { uiCapabilityApproval: true as const } : {}) });
    const c = controller(h.client); await c.refresh(); await c.install(detail, plugin);
    expect(h.requests.find((r) => r.actionId === 'management:begin')!.input.uiConsentVersion).toBe(supported ? 1 : undefined);
  });
  it('retains the UI purpose, trust, approval and Host suppression without assuming them on old Hosts', () => {
    const data = parsePluginManagementSnapshot({ ...snapshot([{ ...plugin, uiCapabilityApproved: true, uiPromptSuppressed: true }]), uiCapabilityApproval: true });
    expect(data.uiCapabilityApproval).toBe(true);
    expect(data.ghosts[0]).toMatchObject({ uiCapabilityApproved: true, uiPromptSuppressed: true });
    expect(parsePluginManagementSnapshot(snapshot()).uiCapabilityApproval).toBeUndefined();
    const consent = { ...confirmation().consent, purpose: 'ui-capability', trust: 'unverified' };
    expect(parsePluginManagementReceipt({ ...confirmation(), consent }, 'operation-1').consent).toMatchObject(consent);
    expect(() => parsePluginManagementSnapshot({ ...snapshot(), uiCapabilityApproval: 'true' })).toThrow('INVALID_RESPONSE');
  });
  it('a page approval from the installed detail of a `_root__` instance can be allowed (the consent names the instance key)', async () => {
    const h = host(() => uiConfirmation());
    h.setFacts({ ...snapshot(), uiCapabilityApproval: true });
    const c = controller(h.client); await c.refresh(); await c.approveUi(plugin);
    expect(c.getState().receipt?.consent?.facts.ghostId).toBe('_root__demo');
    expect(c.consentAllowance()).toMatchObject({ allow: true });
    await c.answer(true);
    expect(h.requests.filter((r) => r.actionId === 'management:answer')).toHaveLength(1);
  });
  it('a receipt in "confirmation" with no consent (withdrawn by the computer) reads as running', () => {
    expect(parsePluginManagementReceipt({ operationId: 'operation-1', phase: 'confirmation' }, 'operation-1')).toEqual({ operationId: 'operation-1', phase: 'running' });
  });
  it('queries a lost UI approval receipt without replaying the answer', async () => {
    const h = host((r) => r.actionId === 'management:begin' ? uiConfirmation() : r.actionId === 'management:answer' ? Promise.reject(new Error('TIMEOUT')) : receipt('succeeded'));
    h.setFacts({ ...snapshot(), uiCapabilityApproval: true });
    const c = controller(h.client); await c.refresh(); await c.approveUi(plugin); await c.answer(true);
    expect(c.getState().outcome).toBe('unknown');
    await c.answer(true); await c.reconcile();
    expect(h.requests.filter((r) => r.actionId === 'management:answer')).toHaveLength(1);
    expect(h.requests.filter((r) => r.actionId === 'management:begin')).toHaveLength(1);
    expect(c.getState().outcome).toBe('succeeded');
  });
  it('a page approval keeps the approval token of the install it was started for', async () => {
    const h = host((r) => r.actionId === 'management:begin' ? uiConfirmation() : receipt('succeeded'));
    h.setFacts({ ...snapshot(), uiCapabilityApproval: true });
    const c = controller(h.client); await c.refresh();
    const slot = createPluginManagementSlot();
    const token = slot.tryAcquire('page-approval', { ...SLOT_WHO, instanceKey: '_root__demo' })!;
    await c.approveUi(plugin, pluginOperationHold(slot, token)); await c.answer(true);
    expect({ outcome: c.getState().outcome, target: c.finishedOperation()?.target }).toEqual({ outcome: 'succeeded', target: pluginApprovalToken(plugin) });
  });
  it.each(['revision', 'owner', 'disconnect'] as const)('does not send a stale UI confirmation after %s changes', async (change) => {
    const h = host(() => uiConfirmation());
    h.setFacts({ ...snapshot(), uiCapabilityApproval: true });
    const c = controller(h.client); await c.refresh(); await c.approveUi(plugin);
    if (change === 'revision') h.setFacts({ ...snapshot([{ ...plugin, approval: { state: 'approved', revision: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } }]), uiCapabilityApproval: true });
    else if (change === 'owner') setMobileAuthOwner('other-owner');
    else c.setOnline(false);
    await c.answer(true);
    expect(h.requests.some((r) => r.actionId === 'management:answer')).toBe(false);
  });
});

it.each([sharedTaskHostPeer('task', 'device'), providerShareHostPeer('share', 'device')])('never sends management requests for a guest peer', async (deviceId) => {
  const invoke = vi.fn();
  const client = createPluginManagementClient({ deviceId, invoke });
  await expect(client.snapshot()).rejects.toThrow('PLUGIN_MANAGEMENT_OWNER_ONLY');
  await expect(client.answer('operation', 'request', true)).rejects.toThrow('PLUGIN_MANAGEMENT_OWNER_ONLY');
  expect(invoke).not.toHaveBeenCalled();
});

it.each([null, 'legacy', [], { ui: { resources: [{ uri: 'ui://run', file: '../page.html' }], tools: { run: {} } } }])(
  'does not show page approval for inert historical mcpApps %j', mcpApps => {
    const parsed = parsePluginManagementSnapshot(snapshot([{ ...plugin, manifest: { ...plugin.manifest, tools: [{ name: 'run' }], mcpApps } }]));
    expect(pluginNeedsUiApproval(parsed.ghosts[0])).toBe(false);
    expect(pluginNeedsUiApproval({ ...parsed.ghosts[0], manifest: { ...parsed.ghosts[0].manifest,
      mcpApps: { ui: { resources: [{ uri: 'ui://run', file: 'page.html' }], tools: { run: {} } } } } })).toBe(true);
  },
);

describe('shared chat plugin hints', () => {
  it('only invalidates the provider cache when AppState returns to active', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const h = host(); promptLink.invoke.mockImplementation(h.invoke);
    appState.currentState = 'active';
    let reads: ReturnType<typeof createPluginPromptReads> | null = null;
    function Probe() { reads = usePluginPromptReads(); return null; }
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => { root.render(createElement(PluginPromptReadsProvider, { children: createElement(Probe) })); });
      await reads!.read('host-1');
      expect(h.requests).toHaveLength(1);
      for (const next of ['background', 'inactive', 'active']) {
        act(() => {
          appState.currentState = next;
          appState.listeners.forEach(listener => listener(next));
        });
        expect(h.requests).toHaveLength(1);
        const read = reads!.read('host-1');
        await vi.advanceTimersByTimeAsync(250);
        await read;
        expect(h.requests).toHaveLength(next === 'active' ? 2 : 1);
      }
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
      appState.currentState = 'active';
      promptLink.invoke.mockReset();
    }
  });
  it('uses the lightweight consent action when the Host advertises it', async () => {
    const requests: Envelope[] = [];
    const invoke = vi.fn(async (_id: string, channel: string, args?: unknown[]) => {
      if (channel.endsWith(':manifest')) return { protocolVersion: 1, collections: [{ id: 'plugins', actions: [
        { id: 'management:snapshot' }, { id: 'management:ui-consent' },
      ] }] };
      const request = args?.[0] as Envelope;
      requests.push(request);
      return { effects: [], result: request.actionId === 'management:ui-consent'
        ? { version: 1, uiCapabilityApproval: true, item: { instanceKey: '_root__demo', name: 'Demo', approvalToken: `approved:${plugin.approval.state === 'approved' ? plugin.approval.revision : 'invalid'}` } }
        : snapshot() };
    }) as unknown as PluginManagementInvoke;
    const reads = createPluginPromptReads(invoke, () => true);
    const display = await reads.read('host-1');
    expect(requests.map(request => request.actionId)).toEqual(['management:ui-consent']);
    expect(display.snapshot).toBeNull();
    expect(display.uiConsent).toMatchObject({ version: 1, uiCapabilityApproval: true, item: { instanceKey: '_root__demo' } });
    expect(parsePluginUiConsent(display.uiConsent)).toEqual(display.uiConsent);
  });
  it('falls back to the full snapshot for an older Host', async () => {
    const h = host(); const reads = createPluginPromptReads(h.invoke, () => true);
    const display = await reads.read('host-1');
    expect(h.requests.map(request => request.actionId)).toEqual(['management:snapshot']);
    expect(display.snapshot?.ghosts).toEqual([]);
    expect(display.uiConsent).toBeUndefined();
  });
  it('re-reads full Host facts by exact instance before a lightweight hint mutation', async () => {
    const needsUi = { ...plugin, manifest: { ...plugin.manifest, tools: [{ name: 'run' }],
      mcpApps: { ui: { resources: [{ uri: 'ui://run', file: 'page.html' }], tools: { run: {} } } } } };
    const actions: string[] = [];
    const invoke = vi.fn(async (_id: string, channel: string, args?: unknown[]) => {
      if (channel.endsWith(':manifest')) return { protocolVersion: 1, collections: [{ id: 'plugins', actions: [
        { id: 'management:snapshot' }, { id: 'management:ui-consent' },
      ] }] };
      const request = args?.[0] as Envelope; actions.push(request.actionId);
      if (request.actionId === 'management:ui-consent') return { effects: [], result: { version: 1,
        uiCapabilityApproval: true, item: { instanceKey: needsUi.instanceKey, name: needsUi.manifest.name,
          approvalToken: `approved:${plugin.approval.state === 'approved' ? plugin.approval.revision : 'invalid'}` } } };
      if (request.actionId === 'management:snapshot') return { effects: [], result: { ...snapshot([needsUi]), uiCapabilityApproval: true } };
      return { effects: [], result: receipt('succeeded') };
    }) as unknown as PluginManagementInvoke;
    const client = createPluginManagementClient({ deviceId: 'host-1', invoke });
    const reads = createPluginPromptReads(invoke, () => true);
    const c = createPluginManagementController(client, { readDisplay: () => reads.read('host-1'), createOperationId: () => 'operation-1' });
    controllers.push(c); await c.refresh();
    const item = c.getState().uiConsent?.item;
    expect(item?.instanceKey).toBe(needsUi.instanceKey);
    await c.approveUiFromConsent(item!);
    expect(actions).toEqual(['management:ui-consent', 'management:snapshot', 'management:begin', 'management:snapshot']);
    expect(c.getState().outcome).toBe('succeeded');
  });
  it('shares concurrent and sequential switches, drops market data, and invalidates on changes/expiry', async () => {
    vi.useFakeTimers();
    const h = host(); const reads = createPluginPromptReads(h.invoke, () => true);
    const results = await Promise.all(Array.from({ length: 20 }, () => reads.read('host-1')));
    for (let n = 0; n < 20; n++) expect(await reads.read('host-1')).toBe(results[0]);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].actionId).toBe('management:snapshot');
    expect(results[0].snapshot?.market.items).toEqual([]);
    const event = {};
    reads.invalidate('host-1', event);
    const fresh = reads.read('host-1');
    reads.invalidate('host-1', event);
    await vi.advanceTimersByTimeAsync(250);
    await fresh;
    expect(h.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30001);
    await reads.read('host-1');
    expect(h.requests).toHaveLength(3);
  });
  it('coalesces a notification burst and keeps one in-flight refresh', async () => {
    vi.useFakeTimers(); const h = host(); const reads = createPluginPromptReads(h.invoke, () => true);
    await reads.read('host-1'); h.requests.length = 0;
    const event = {}; reads.invalidate('host-1', event); const first = reads.read('host-1');
    reads.invalidate('host-1', event); const second = reads.read('host-1');
    expect(second).toBe(first); await vi.advanceTimersByTimeAsync(250); await first;
    expect(h.requests).toHaveLength(1);
  });
  it('rejects invalidated in-flight replies and retries after a read failure', async () => {
    vi.useFakeTimers();
    try {
      const h = host(); const pending = deferred<unknown>();
      const invoke = vi.fn().mockReturnValueOnce(pending.promise).mockImplementation(h.invoke) as PluginManagementInvoke;
      const reads = createPluginPromptReads(invoke, () => true);
      const settled = async <T,>(assertion: Promise<T>) => { await vi.advanceTimersByTimeAsync(300); return assertion; };
      const first = reads.read('host-1');
      const rejection = expect(first).rejects.toThrow('PLUGIN_MANAGEMENT_STALE');
      await Promise.resolve(); reads.invalidate(); pending.resolve(capability); await rejection;
      await settled(expect(reads.read('host-1')).resolves.toMatchObject({ capability: 'supported' }));
      reads.invalidate();
      vi.mocked(invoke).mockRejectedValueOnce(new Error('offline'));
      await settled(expect(reads.read('host-1')).rejects.toThrow('offline'));
      await settled(expect(reads.read('host-1')).resolves.toMatchObject({ capability: 'supported' }));
    } finally { vi.useRealTimers(); }
  });
  it('rechecks live facts before a mutation even when the display was shared', async () => {
    const h = host(); const reads = createPluginPromptReads(h.invoke, () => true);
    const c = createPluginManagementController(h.client, { readDisplay: () => reads.read('host-1') });
    controllers.push(c); await c.refresh();
    h.setFacts(snapshot([]));
    await c.setEnabled(plugin, false);
    expect(h.requests.map(r => r.actionId)).toEqual(['management:snapshot', 'management:snapshot']);
    expect(c.getState()).toMatchObject({ outcome: 'failed', errorCode: 'PLUGIN_INSTALL_CHANGED' });
  });
  it('fences a shared read when the account changes', async () => {
    const h = host(); const pending = deferred<unknown>();
    const invoke = vi.fn().mockReturnValueOnce(pending.promise).mockImplementation(h.invoke) as PluginManagementInvoke;
    const reads = createPluginPromptReads(invoke, () => true);
    const first = reads.read('host-1'); const rejection = expect(first).rejects.toThrow('PLUGIN_MANAGEMENT_STALE');
    await Promise.resolve(); setMobileAuthOwner('new-owner'); pending.resolve(capability); await rejection;
  });
});

it('does not reuse a chat hint across a sessions subscription gap', async () => {
  const h = host(); let subscription: number | null = 1;
  const reads = createPluginPromptReads(h.invoke, () => true, () => subscription);
  await reads.read('host-1'); await reads.read('host-1'); expect(h.requests).toHaveLength(1);
  subscription = null; await reads.read('host-1'); expect(h.requests).toHaveLength(2);
  subscription = 2; await reads.read('host-1'); expect(h.requests).toHaveLength(3);
});

it('retains an actionable UI hint while excluding suppressed, approved and unrelated plugins', async () => {
  const h = host();
  const needsUi = { ...plugin, manifest: { ...plugin.manifest, tools: [{ name: 'run' }],
    mcpApps: { ui: { resources: [{ uri: 'ui://run', file: 'page.html' }], tools: { run: {} } } } } };
  h.setFacts({ ...snapshot([needsUi,
    { ...needsUi, instanceKey: '_root__suppressed', uiPromptSuppressed: true },
    { ...needsUi, instanceKey: '_root__approved', uiCapabilityApproved: true },
    { ...plugin, instanceKey: '_root__ordinary' }]), uiCapabilityApproval: true });
  const reads = createPluginPromptReads(h.invoke, () => true);
  const display = await reads.read('host-1');
  expect(display.snapshot?.ghosts).toEqual([needsUi]);
  expect(display.snapshot?.uiCapabilityApproval).toBe(true);
  expect(display.snapshot?.market.items).toEqual([]);
});

describe('plugin hint review regressions', () => {
  const needsUi: ManagedPlugin = { ...plugin, manifest: { ...plugin.manifest, tools: [{ name: 'run' }],
    mcpApps: { ui: { resources: [{ uri: 'ui://run', file: 'page.html' }], tools: { run: {} } } } } };
  const consent = { version: 1 as const, uiCapabilityApproval: true as const, item: {
    instanceKey: plugin.instanceKey, name: plugin.manifest.name,
    approvalToken: 'approved:12345678-1234-4123-8123-123456789abc',
  } };
  function compactHost() {
    const h = host(() => receipt('succeeded'));
    const invoke: PluginManagementInvoke = async (id, channel, args, options) => {
      options?.preSend?.();
      if (channel.endsWith(':manifest')) return { collections: [{ id: 'plugins', actions: [
        { id: 'management:snapshot' }, { id: 'management:ui-consent' },
      ] }] } as never;
      if ((args?.[0] as Envelope)?.actionId === 'management:ui-consent') return { result: consent } as never;
      return h.invoke(id, channel, args, options);
    };
    const client = createPluginManagementClient({ deviceId: 'host-1', invoke });
    const reads = createPluginPromptReads(invoke, () => true);
    const c = createPluginManagementController(client, { readDisplay: () => reads.read('host-1'), createOperationId: () => 'operation-1' });
    controllers.push(c);
    return { ...h, c };
  }
  it.each(['approveUiFromConsent', 'deferUiFromConsent'] as const)(
    'keeps the displayed approval revision for %s', async action => {
      vi.useFakeTimers();
      const h = compactHost(); await h.c.refresh();
      const displayed = h.c.getState().uiConsent!.item!;
      h.setFacts({ ...snapshot([{ ...needsUi, approval: { state: 'approved', revision: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } }]), uiCapabilityApproval: true });
      await h.c[action](displayed);
      expect(h.requests.filter(r => r.actionId === 'management:begin')).toHaveLength(0);
      expect(h.c.getState()).toMatchObject({ outcome: 'failed', errorCode: 'PLUGIN_INSTALL_CHANGED' });
      h.setFacts({ ...snapshot([needsUi]), uiCapabilityApproval: true });
      await h.c[action](displayed);
      expect(h.requests.filter(r => r.actionId === 'management:begin')).toEqual([
        expect.objectContaining({ resourceRef: expect.objectContaining({ id: displayed.instanceKey }),
          input: expect.objectContaining({ expectedInstalledApproval: displayed.approvalToken }) }),
      ]);
    },
  );
  it.each([{ queued: false, retryFails: false }, { queued: true, retryFails: false }, { queued: true, retryFails: true }])(
    'consumes a notification queued during a failed read ($queued, retryFails=$retryFails)', async ({ queued, retryFails }) => {
    vi.useFakeTimers();
    const h = host(); const pending = deferred<unknown>(); let calls = 0;
    const invoke: PluginManagementInvoke = async (id, channel, args, options) => {
      if (!channel.endsWith(':manifest')) {
        calls++;
        if (calls === 1) return await pending.promise as never;
        if (retryFails) throw new Error('READ_FAILED');
      }
      return h.invoke(id, channel, args, options);
    };
    const reads = createPluginPromptReads(invoke, () => true);
    const release = reads.retain('host-1');
    const result = reads.read('host-1').catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    if (queued) { reads.invalidate('host-1', {}); void reads.read('host-1').catch(() => {}); }
    pending.reject(new Error('READ_FAILED'));
    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toBe(queued ? 2 : 1);
    expect(await result).toMatchObject(queued && !retryFails ? { capability: 'supported' } : { message: 'READ_FAILED' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(queued ? 2 : 1);
    release();
  });
  it('consumes distinct notifications received inside the same debounce window', async () => {
    vi.useFakeTimers();
    const h = host(); const reads = createPluginPromptReads(h.invoke, () => true);
    await reads.read('host-1');
    reads.invalidate('host-1', {}); const result = reads.read('host-1');
    await vi.advanceTimersByTimeAsync(100);
    reads.invalidate('host-1', {}); void reads.read('host-1');
    await vi.advanceTimersByTimeAsync(1000); await result;
    expect(h.requests.map(r => r.actionId)).toEqual(['management:snapshot', 'management:snapshot']);
  });
  it('does not let an old read clear a new connection generation in-flight read', async () => {
    vi.useFakeTimers();
    const h = host(); const old = deferred<unknown>(), fresh = deferred<unknown>(); let calls = 0;
    const invoke: PluginManagementInvoke = async (id, channel, args, options) => {
      if (!channel.endsWith(':manifest')) {
        calls++;
        if (calls === 1) return await old.promise as never;
        if (calls === 2) return await fresh.promise as never;
      }
      return h.invoke(id, channel, args, options);
    };
    const reads = createPluginPromptReads(invoke, () => true);
    const first = reads.read('host-1').catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    reads.invalidate();
    const second = reads.read('host-1').catch(error => error);
    await vi.advanceTimersByTimeAsync(250);
    old.resolve({ result: snapshot() });
    expect(await first).toMatchObject({ message: 'PLUGIN_MANAGEMENT_STALE' });
    const third = reads.read('host-1').catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    fresh.resolve({ result: snapshot() });
    const results = await Promise.all([second, third]);
    expect(calls).toBe(2);
    expect(results).toEqual([expect.objectContaining({ capability: 'supported' }), expect.objectContaining({ capability: 'supported' })]);
  });
  it.each(['unsupported', 'snapshot', 'ui-consent'] as const)(
    'requires UI approval capability for proactive hints (%s)', async source => {
      vi.useFakeTimers();
      const h = host(); h.setFacts({ ...snapshot([needsUi]), ...(source === 'snapshot' ? { uiCapabilityApproval: true as const } : {}) });
      const c = controller(h.client); await c.refresh();
      const state = source === 'ui-consent' ? { ...c.getState(), snapshot: null, uiConsent: consent } : c.getState();
      const target = source === 'ui-consent' ? consent.item : needsUi;
      const notice = pluginUiApprovalNotice(target, state, c, key => key, true);
      if (source === 'unsupported') {
        expect(notice).toBeUndefined();
        expect(pluginUiApprovalNotice(target, state, c, key => key)?.detail).toBe('plugins.uiApproval.updateHost');
      } else expect(notice?.actions).toHaveLength(2);
    },
  );
});

it.each(['begin', 'answer'] as const)('keeps full authorization facts when a hint wins during %s', async stage => {
  vi.useFakeTimers();
  const pending = deferred<unknown>(); let fullReads = 0;
  const h = host(() => stage === 'answer' ? confirmation() : receipt('succeeded'));
  h.setFacts({ ...snapshot(), uiCapabilityApproval: true });
  const item = { instanceKey: plugin.instanceKey, name: plugin.manifest.name,
    approvalToken: 'approved:12345678-1234-4123-8123-123456789abc' };
  const invoke: PluginManagementInvoke = async (id, channel, args, opts) => {
    opts?.preSend?.();
    const action = (args?.[0] as Envelope)?.actionId;
    if (channel.endsWith(':manifest')) return { collections: [{ id: 'plugins', actions: [
      { id: 'management:snapshot' }, { id: 'management:ui-consent' },
    ] }] } as never;
    if (action === 'management:ui-consent') return { result: { version: 1, uiCapabilityApproval: true, item } } as never;
    if (action === 'management:snapshot' && ++fullReads === (stage === 'begin' ? 1 : 2)) return await pending.promise as never;
    return h.invoke(id, channel, args, opts);
  };
  const reads = createPluginPromptReads(invoke, () => true);
  const c = createPluginManagementController(createPluginManagementClient({ deviceId: 'host-1', invoke }), {
    readDisplay: () => reads.read('host-1'), createOperationId: () => 'operation-1',
  });
  controllers.push(c); await c.refresh();
  if (stage === 'answer') await c.approveUiFromConsent(item);
  const operation = stage === 'begin' ? c.approveUiFromConsent(item) : c.answer(true);
  await vi.advanceTimersByTimeAsync(0);
  reads.invalidate('host-1', {}); const refreshed = c.refresh();
  await vi.advanceTimersByTimeAsync(250); await refreshed;
  expect(c.getState().snapshot).toBeNull();
  pending.resolve({ result: { ...snapshot(), uiCapabilityApproval: true } });
  await operation;
  expect(h.requests.filter(r => r.actionId === `management:${stage}`)).toHaveLength(1);
  expect(c.getState().errorCode).toBeNull();
});

it.each([
  [{ kind: 'market' }, undefined],
  [{ kind: 'local' }, 'mcpApps.source.local'],
  [{ kind: 'third-party' }, 'mcpApps.source.third-party'],
  [{ kind: 'future' }, 'mcpApps.source.unknown'],
  [undefined, 'mcpApps.source.unknown'],
])('presents installation source independently of the legacy confirmation trust (%j)', (installationSource, warning) => {
  const input = { ...confirmation(), consent: { ...confirmation().consent, trust: 'unverified', ...(installationSource ? { installationSource } : {}) } };
  const consent = parsePluginManagementReceipt(input, 'operation-1').consent!;
  expect(pluginConsentPresentation(consent, key => key).trust).toBe(warning);
  expect(consent.trust).toBe('unverified');
  expect(() => parsePluginManagementReceipt({ ...input, consent: { ...input.consent, trust: 'local' } }, 'operation-1')).toThrow('INVALID_RESPONSE');
});

describe('confirmation sheet wording', () => {
  const t = (key: string, args?: Record<string, unknown>) => {
    const values = Object.entries(args ?? {}).filter(([name]) => name !== 'defaultValue').map(([name, value]) => `${name}=${String(value)}`);
    return values.length ? `${key}(${values.join(',')})` : key;
  };
  const item = (key: string, kind: string, labelKey: string, detailKey?: string) => ({ key, kind, labelKey, ...(detailKey ? { detailKey } : {}) });
  const nodeExecute = (labelKey = 'nodeRuntime') => item('node:execute', 'node', labelKey, 'nodeRuntimeDetail');
  const install = (consent: Record<string, unknown>, permissions: any[]) => ({ requestId: 'r', initiator: 'user', origin: 'market',
    ...consent, facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '1', permissions } }) as any;

  it('keeps the public or organization plugin scope and treats any other value as absent', () => {
    const receipt = confirmation();
    for (const pluginScope of ['public', 'organization'] as const) {
      expect(parsePluginManagementReceipt({ ...receipt, consent: { ...receipt.consent, pluginScope } }, 'operation-1').consent?.pluginScope)
        .toBe(pluginScope);
    }
    for (const pluginScope of ['personal', 'team', 42, null, { kind: 'public' }]) {
      const parsed = parsePluginManagementReceipt({ ...receipt, consent: { ...receipt.consent, pluginScope } }, 'operation-1');
      expect(parsed.phase).toBe('confirmation');
      expect(parsed.consent).not.toHaveProperty('pluginScope');
      expect(parsed.consent).toMatchObject({ requestId: receipt.consent?.requestId, facts: receipt.consent?.facts });
    }
  });

  it('words the Cindy identity permission by install source and keeps the legacy wording without hosts', () => {
    const identity = { key: 'network:secret:id:oidc-token', kind: 'network', labelKey: 'networkSecretOrganizationIdentity',
      labelArgs: { name: 'Cindy Identity', hosts: 'a.x.test, b.x.test' }, detail: 'a.x.test\nb.x.test' };
    const title = (consent: Record<string, unknown>, permission = identity) =>
      pluginConsentPresentation(install(consent, [permission]), t, 'Mac').permissions[0]!.title;
    const args = '(name=Cindy Identity,hosts=a.x.test, b.x.test)';
    expect(title({ pluginScope: 'public', trust: 'cindy-official', installationSource: { kind: 'official' } }))
      .toBe('plugins.management.permissions.networkSecretPublicIdentity' + args);
    expect(title({ pluginScope: 'organization', trust: 'cindy-official', installationSource: { kind: 'market' } }))
      .toBe('plugins.management.permissions.networkSecretOrganizationIdentityHosts' + args);
    expect(title({ installationSource: { kind: 'organization', namespace: 'acme' } }))
      .toBe('plugins.management.permissions.networkSecretOrganizationIdentityHosts' + args);
    for (const installationSource of [{ kind: 'official' }, { kind: 'market' }, { kind: 'unknown' }]) {
      expect(title({ trust: 'cindy-official', installationSource }))
        .toBe('plugins.management.permissions.networkSecretOrganizationIdentityHosts' + args);
    }
    expect(title({ origin: 'forge', installationSource: { kind: 'local' } }))
      .toBe('plugins.management.permissions.networkSecretOrganizationIdentityHosts' + args);
    expect(title({ origin: 'forge', pluginScope: 'public', installationSource: { kind: 'local' } }))
      .toBe('plugins.management.permissions.networkSecretPublicIdentity' + args);
    expect(title({ origin: 'local-file', installationSource: { kind: 'local' } }))
      .toBe('plugins.management.permissions.networkSecretOrganizationIdentityHosts' + args);
    expect(title({ origin: 'local-file', purpose: 'ui-capability', installationSource: { kind: 'market' } }))
      .toBe('plugins.management.permissions.networkSecretPublicIdentity' + args);
    expect(title({ origin: 'local-file', purpose: 'ui-capability', installationSource: { kind: 'unknown' } }))
      .toBe('plugins.management.permissions.networkSecretIdentityHosts' + args);
    expect(title({}, { ...identity, labelArgs: { name: 'Cindy Identity' } as typeof identity.labelArgs }))
      .toBe('plugins.management.permissions.networkSecretOrganizationIdentity(name=Cindy Identity)');
  });

  it('lists the identity receiving hosts only in the title, while a sender without hosts in the label keeps the detail', () => {
    const identity = { key: 'network:secret:id:oidc-token', kind: 'network', labelKey: 'networkSecretOrganizationIdentity',
      labelArgs: { name: 'Cindy Identity', hosts: 'a.x.test' }, detailKey: 'networkSecretOrganizationIdentityDetail', detail: 'a.x.test' };
    const row = (permission: typeof identity) =>
      pluginConsentPresentation(install({ pluginScope: 'organization' }, [permission]), t, 'Mac').permissions[0]!;
    expect(row(identity).title).toContain('a.x.test');
    expect(row(identity).detail).not.toContain('a.x.test');
    expect(row(identity).detail).toContain('networkSecretOrganizationIdentityDetail');
    expect(row({ ...identity, labelArgs: { name: 'Cindy Identity' } as typeof identity.labelArgs }).detail).toContain('a.x.test');
  });

  it('shows each page’s compute features from the Host receipt', () => {
    const receipt = confirmation();
    const pages = [{ uri: 'ui://filter', features: ['worker'] }, { uri: 'ui://report', features: ['wasm'] }];
    const rendered = (facts: object) => pluginConsentPresentation(parsePluginManagementReceipt({
      ...receipt, consent: { ...receipt.consent, facts },
    }, 'operation-1').consent!, t);
    const base = { ghostId: 'demo', name: 'Demo', version: '2' };
    const first = rendered({ ...base, kind: 'install', permissions: [{
      key: 'ui:pages', kind: 'panel', labelKey: 'mcpUi', pageBrowserFeatures: pages,
    }] });
    const update = rendered({ ...base, kind: 'update', previousVersion: '1', added: [], removed: [],
      unchangedCount: 1, builtinOauthClientChanged: false, unchangedPageBrowserFeatures: pages });
    for (const text of [first.permissions[0].detail, update.unchanged]) {
      expect(text).toContain('page=ui://filter,features=plugins.management.permissions.pageWorker)');
      expect(text).toContain('page=ui://report,features=plugins.management.permissions.pageWasm)');
    }
  });

  it('pins the engine interruption warning and labels the destructive update action', () => {
    const request = { ...confirmation(), consent: { ...confirmation().consent, runningEngineTurnCount: 2 } };
    const consent = parsePluginManagementReceipt(request, 'operation-1').consent!;
    const presentation = pluginConsentPresentation(consent, t);
    expect(presentation.highRisk?.lines[0]).toBe('plugins.management.runningEngineTasksWarning(count=2)');
    expect(presentation.allowLabel).toBe('plugins.management.confirmUpdateRunningEngine');
    expect(() => parsePluginManagementReceipt({ ...request, consent: { ...request.consent, runningEngineTurnCount: 0 } }, 'operation-1')).toThrow('INVALID_RESPONSE');
  });

  it('shows a source switch like a first install, with the sentence for its origin', () => {
    const permissions = [nodeExecute(), item('agent:background', 'agent', 'agentBackground'), item('tool:open', 'tool', 'tool')];
    const market = pluginConsentPresentation(install({ originSourceChanged: true }, permissions), t, 'Mac');
    expect(market.originSourceChanged).toBe('plugins.notice.consentSource.marketSourceChanged');
    expect(market.repository).toBeUndefined();
    expect(market.allowBlocked).toBe(false);
    expect(market.device).toBe('Mac');
    expect(market.permissions).toHaveLength(3);
    expect(market.highRisk?.lines).toHaveLength(2);
    const git = { kind: 'git', repository: 'github.com/acme/plugins', sourceId: 'SourceB_0123456789abcd' };
    const custom = pluginConsentPresentation(install({ origin: 'custom-market', originLabel: 'Team', originSource: git, originSourceChanged: true }, permissions), t, 'Mac');
    expect(custom.originSourceChanged).toBe('plugins.notice.consentSource.originSourceChanged');
    expect(custom).toMatchObject({ allowBlocked: false, device: 'Mac' });
    expect(custom.highRisk?.lines).toHaveLength(2);
    const folder = pluginConsentPresentation(install({ origin: 'custom-market', originLabel: 'Team',
      originSource: { kind: 'local', sourceId: 'SourceB_0123456789abcd' }, originSourceChanged: true }, permissions), t, 'Mac');
    expect(folder).toMatchObject({ originSourceChanged: 'plugins.notice.consentSource.sourceChangedIsolated', allowBlocked: false });
    const sourceless = pluginConsentPresentation(install({ origin: 'custom-market', originLabel: 'Team', originSourceChanged: true }, permissions), t, 'Mac');
    expect(sourceless).toMatchObject({ originSourceChanged: 'plugins.notice.consentSource.sourceChangedIsolated', allowBlocked: true });
    expect(pluginConsentPresentation(install({ origin: 'local-file', originSourceChanged: true }, permissions), t, 'Mac').originSourceChanged).toBeUndefined();
    expect(pluginConsentPresentation(install({}, permissions), t, 'Mac').device).toBe('plugins.market.installTo(device=Mac)');
  });
  it('pins the Host items it treats as high risk, by their stable keys', () => {
    for (const key of ['node:execute', 'node:secret:token:worker.cjs:run', 'node:resident', 'agent:background', 'agent:errand'])
      expect(isPinnedHighRiskPermission({ key })).toBe(true);
    for (const key of ['node:child-spawn', 'agent:user-action', 'agent:tasks', 'harnesses', 'fs', 'notify', 'code'])
      expect(isPinnedHighRiskPermission({ key })).toBe(false);
    const secret = { ...item('node:secret:token:worker.cjs:run', 'node', 'nodeSecret', 'nodeSecretDetail'), labelArgs: { name: 'API token' }, detail: 'run' };
    const view = pluginConsentPresentation(install({}, [item('notify', 'notify', 'notify', 'notifyDetail'), secret, nodeExecute('nodeMcp')]), t, 'Mac');
    expect(view.highRisk).toEqual({ title: 'plugins.management.highRiskTitleCount(title=plugins.management.highRiskTitle,count=2)',
      lines: ['plugins.management.permissions.nodeMcp', 'plugins.management.permissions.nodeSecretOne'] });
    expect(view.permissions.map((row) => [row.title, row.detail])).toEqual([
      ['plugins.management.permissions.nodeSecret(name=API token)', 'plugins.management.permissions.nodeSecretDetail\n\nrun'],
      ['plugins.management.permissions.nodeMcp', 'plugins.management.permissions.nodeRuntimeDetail'],
      ['plugins.management.permissions.notify', 'plugins.management.permissions.notifyDetail'],
    ]);
    expect(pluginConsentPresentation(install({}, [item('notify', 'notify', 'notify', 'notifyDetail')]), t).highRisk).toBeUndefined();
  });

  it('keeps the pinned summary bounded for many credential bindings and methods', () => {
    const methods = Array.from({ length: 16 }, (_, index) => `method_${index}`);
    const bindings = Array.from({ length: 4 }, (_, index) => ({ ...item(`node:secret:token${index}:worker.cjs:${methods.join(',')}`,
      'node', 'nodeSecret', 'nodeSecretDetail'), labelArgs: { name: `Token ${index}` }, detail: methods.join('\n') }));
    const view = pluginConsentPresentation(install({}, [...bindings, item('node:resident', 'node', 'nodeResident', 'nodeResidentDetail'),
      nodeExecute(), item('agent:background', 'agent', 'agentBackground', 'agentBackgroundDetail'),
      item('agent:errand', 'agent', 'agentErrand', 'agentErrandDetail')]), t, 'Mac');
    expect(view.highRisk?.lines).toEqual(['plugins.management.permissions.nodeRuntime', 'plugins.management.permissions.nodeSecretCount(count=4)',
      'plugins.management.permissions.nodeResident', 'plugins.management.permissions.agentBackground', 'plugins.management.permissions.agentErrand']);
    expect(JSON.stringify(view.highRisk)).not.toMatch(/method_|Token \d/);
    const scrolled = view.permissions.map((row) => `${row.title}\n${row.detail}`).join('\n');
    for (let index = 0; index < 4; index++) expect(scrolled).toContain(`Token ${index}`);
    for (const method of methods) expect(scrolled.split(method).length - 1).toBeGreaterThanOrEqual(4);
  });
  it('names the receiver first in the pinned credential lines', async () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const strings = (await import(`@/i18n/locales/${locale}/plugins.json`)).default.management.permissions;
      const receiver = locale === 'en' ? 'Local Node program' : '本机 Node 程序';
      expect(strings.nodeSecretOne.startsWith(receiver)).toBe(true);
      expect(strings.nodeSecretCount.startsWith(receiver)).toBe(true);
    }
  });
  it('never squeezes a text area to nothing: compact when the identity block and two items do not fit (maintainer numbers)', () => {
    expect(planConsentSheet({ available: 100, identity: 384, heading: 40, lines: [36, 48, 40, 40, 48], gap: 4 })).toEqual({ mode: 'compact' });
    expect(planConsentSheet({ available: 640, identity: 210, heading: 20, lines: [20, 20, 20, 20, 20], gap: 4 }))
      .toEqual({ mode: 'regular', summaryLines: 116, clipped: false, guaranteed: 44 });
    expect(planConsentSheet({ available: 332, identity: 230, heading: 25, lines: [20, 20, 20, 20, 20], gap: 4 }))
      .toEqual({ mode: 'regular', summaryLines: 77, clipped: true, guaranteed: 44 });
    expect(planConsentSheet({ available: 255 + 55, identity: 230, heading: 25, lines: [27, 27, 27, 27, 27], gap: 0 })).toEqual({ mode: 'compact' });
    expect(planConsentSheet({ available: 255 + 54 + CONSENT_FADE_HEIGHT, identity: 230, heading: 25, lines: [27, 27, 27, 27, 27], gap: 0 }))
      .toEqual({ mode: 'regular', summaryLines: 54 + CONSENT_FADE_HEIGHT, clipped: true, guaranteed: 54 });
  });
  it('keeps the two-layout invariants for every height, text size and item count', () => {
    const availables = [0, 1, 10, 43, 44, 88, 100, 200, 320, 480, 640, 900];
    const identities = [0, 40, 120, 230, 384, 600];
    const headings = [0, 20, 40, 60];
    const patterns = [[20], [36, 48, 40], [48]];
    let checked = 0;
    for (const gap of [4, 8]) for (const available of availables) for (const identity of identities) for (const heading of headings)
      for (let count = 0; count <= 6; count++) for (const pattern of patterns) {
        const lines = Array.from({ length: count }, (_, index) => pattern[index % pattern.length]);
        const input = { available, identity, heading, lines, gap };
        const name = JSON.stringify(input);
        const plan = planConsentSheet(input);
        checked += 1;
        expect(planConsentSheet({ ...input, lines: [...lines] }), name).toEqual(plan);
        expect(planConsentSheet({ ...input, summaryHint: 48, listHint: 48 } as typeof input), name).toEqual(plan);
        if (count === 0) { expect(plan, name).toEqual({ mode: 'regular', summaryLines: 0, clipped: false, guaranteed: 0 }); continue; }
        const measured = identity > 0 && heading > 0;
        const sum = (n: number) => lines.slice(0, n).reduce((total, line) => total + line, 0) + Math.max(0, Math.min(n, count) - 1) * gap;
        const floor = sum(Math.min(2, count)), full = sum(count);
        if (plan.mode === 'compact') {
          if (measured) expect(identity + heading + Math.min(full, floor + gap + CONSENT_FADE_HEIGHT), name).toBeGreaterThan(available);
          continue;
        }
        expect(plan.summaryLines, name).toBeGreaterThan(0);
        if (measured) {
          expect(plan.summaryLines, name).toBeGreaterThanOrEqual(floor);
          expect(plan.summaryLines, name).toBeLessThanOrEqual(full);
          expect(plan.clipped, name).toBe(plan.summaryLines < full);
          expect(identity + heading + plan.summaryLines, name).toBeLessThanOrEqual(available);
          expect(plan.guaranteed, name).toBe(floor);
          if (consentSummaryFadeAllowed(plan)) expect(plan.summaryLines - CONSENT_FADE_HEIGHT, name).toBeGreaterThanOrEqual(plan.guaranteed);
          if (plan.clipped) expect(consentSummaryFadeAllowed(plan), name).toBe(true);
        } else {
          expect(plan.summaryLines + PINNED_HIGH_RISK_MIN_HEIGHT, name).toBeLessThanOrEqual(available);
        }
      }
    expect(checked).toBe(2 * availables.length * identities.length * headings.length * 7 * patterns.length);
  });
  it('orders the pinned classes the same way whatever order the package declares them in', () => {
    const resident = item('node:resident', 'node', 'nodeResident', 'nodeResidentDetail');
    const errand = item('agent:errand', 'agent', 'agentErrand', 'agentErrandDetail');
    const background = item('agent:background', 'agent', 'agentBackground', 'agentBackgroundDetail');
    const view = pluginConsentPresentation(install({}, [errand, resident, background, nodeExecute()]), t, 'Mac');
    expect(view.highRisk?.lines).toEqual(['plugins.management.permissions.nodeRuntime', 'plugins.management.permissions.nodeResident',
      'plugins.management.permissions.agentBackground', 'plugins.management.permissions.agentErrand']);
  });
  it('pins an update that only adds a credential binding to an approved Node plugin', () => {
    const secret = { ...item('node:secret:token:worker.cjs:run', 'node', 'nodeSecret', 'nodeSecretDetail'), labelArgs: { name: 'API token' }, detail: 'run' };
    const view = pluginConsentPresentation({ requestId: 'r', initiator: 'user', origin: 'market',
      facts: { kind: 'update', ghostId: 'demo', name: 'Demo', version: '2', previousVersion: '1', added: [secret], removed: [],
        unchangedCount: 3, builtinOauthClientChanged: false } } as any, t, 'Mac');
    expect(view.highRisk).toEqual({ title: 'plugins.management.highRiskTitleCount(title=plugins.management.highRiskTitle,count=1)', lines: ['plugins.management.permissions.nodeSecretOne'] });
    expect(view.permissions[0]).toEqual({ title: 'plugins.management.permissions.added · plugins.management.permissions.nodeSecret(name=API token)',
      detail: 'plugins.management.permissions.nodeSecretDetail\n\nrun' });
  });
  it('keeps the package-declared name out of the pinned line for an update that adds one binding with a long name', () => {
    const name = 'Production deployment token\nfor the shared release pipeline\n(rotated every Monday)';
    const secret = { ...item('node:secret:deploy:worker.cjs:publish', 'node', 'nodeSecret', 'nodeSecretDetail'), labelArgs: { name }, detail: 'publish' };
    const view = pluginConsentPresentation({ requestId: 'r', initiator: 'user', origin: 'market',
      facts: { kind: 'update', ghostId: 'demo', name: 'Demo', version: '2', previousVersion: '1', added: [secret], removed: [],
        unchangedCount: 3, builtinOauthClientChanged: false } } as any, t, 'Mac');
    expect(view.highRisk?.lines).toEqual(['plugins.management.permissions.nodeSecretOne']);
    expect(JSON.stringify(view.highRisk)).not.toContain('Production');
    expect(view.permissions[0].title).toContain(name);
    expect(view.permissions[0].detail).toContain('publish');
  });
  it('pins Agent high-risk permissions in a first install without Node', () => {
    const view = pluginConsentPresentation(install({}, [item('agent:errand', 'agent', 'agentErrand', 'agentErrandDetail'),
      item('agent:background', 'agent', 'agentBackground', 'agentBackgroundDetail'), item('agent:user-action', 'agent', 'agentUserAction', 'agentUserActionDetail')]), t, 'Mac');
    expect(view.highRisk?.lines).toEqual(['plugins.management.permissions.agentBackground', 'plugins.management.permissions.agentErrand']);
    expect(view.permissions[2]).toEqual({ title: 'plugins.management.permissions.agentUserAction', detail: 'plugins.management.permissions.agentUserActionDetail' });
  });

  it('uses the computer\'s source line and source notices, and says which computer a new install goes to', () => {
    const official = pluginConsentPresentation(install({}, []), t, 'Mac');
    expect(official).toMatchObject({ device: 'plugins.market.installTo(device=Mac)', origin: 'plugins.notice.consentSource.market', sourceNotice: undefined });
    expect(pluginConsentPresentation(install({ communityMarket: true }, []), t)).toMatchObject({
      origin: 'plugins.notice.consentSource.market', sourceNotice: 'plugins.notice.sourceNotice.community' });
    expect(pluginConsentPresentation(install({ origin: 'custom-market', originLabel: 'Demo Git Market' }, []), t)).toMatchObject({
      origin: 'plugins.notice.consentSource.customMarket(name=Demo Git Market)', sourceNotice: 'plugins.notice.sourceNotice.customMarket' });
    expect(pluginConsentPresentation(install({ origin: 'custom-market' }, []), t).origin).toBe('plugins.notice.consentSource.customMarketUnnamed');
    expect(pluginConsentPresentation(install({ origin: 'local-file' }, []), t)).toMatchObject({
      origin: 'plugins.notice.consentSource.localFile', sourceNotice: 'plugins.notice.sourceNotice.localFile' });
    expect(pluginConsentPresentation(install({ initiator: 'agent' }, []), t).origin)
      .toBe('plugins.notice.consentSource.initiatedByAgent(origin=plugins.notice.consentSource.market)');
    expect(pluginConsentPresentation(install({ purpose: 'ui-capability' }, []), t).origin)
      .toBe('plugins.notice.consentSource.market · plugins.uiApproval.purpose');
  });

  it('pins a high-risk item in an update only when the update adds it', () => {
    const update = (added: any[], removed: any[]) => ({ requestId: 'r', initiator: 'user', origin: 'market', communityMarket: true,
      facts: { kind: 'update', ghostId: 'demo', name: 'Demo', version: '2', previousVersion: '1', added, removed,
        unchangedCount: 2, builtinOauthClientChanged: false } }) as any;
    const adds = pluginConsentPresentation(update([item('notify', 'notify', 'notify'), nodeExecute()], []), t, 'Mac');
    expect(adds).toMatchObject({ device: 'Mac', sourceNotice: undefined,
      highRisk: { title: 'plugins.management.highRiskTitleCount(title=plugins.management.highRiskTitle,count=1)', lines: ['plugins.management.permissions.nodeRuntime'] } });
    expect(adds.permissions[0].title).toBe('plugins.management.permissions.added · plugins.management.permissions.nodeRuntime');
    const removes = pluginConsentPresentation(update([item('notify', 'notify', 'notify')], [nodeExecute()]), t, 'Mac');
    expect(removes.highRisk).toBeUndefined();
    expect(removes.permissions[1]).toEqual({ title: 'plugins.management.permissions.removed · plugins.management.permissions.nodeRuntime',
      detail: 'plugins.management.permissions.nodeRuntimeDetail' });
  });

  it('names the repository of a custom-market install right under the computer line', () => {
    const custom = (originSource?: unknown) => install({ origin: 'custom-market', originLabel: 'Acme',
      ...(originSource ? { originSource } : {}) }, []);
    expect(pluginConsentPresentation(custom({ kind: 'git', repository: 'github.com/acme/plugins' }), t, 'Mac'))
      .toMatchObject({ device: 'plugins.market.installTo(device=Mac)', repository: 'plugins.notice.consentSource.repository(repository=github.com/acme/plugins)' });
    expect(pluginConsentPresentation(custom({ kind: 'git', repository: 'github.com/acme/plugins', ref: 'main' }), t).repository)
      .toBe('plugins.notice.consentSource.repositoryRef(repository=github.com/acme/plugins,ref=main)');
    expect(pluginConsentPresentation(custom({ kind: 'local' }), t).repository).toBe('plugins.notice.consentSource.localFolder');
    expect(pluginConsentPresentation(install({ originSource: { kind: 'git', repository: 'github.com/acme/plugins' } }, []), t).repository).toBeUndefined();
  });
  it('blocks Allow for a custom-market install or update without a source, and for another source than the one chosen', () => {
    const named = install({ origin: 'custom-market', originLabel: 'Acme', originSource: { kind: 'git', repository: 'github.com/acme/plugins' } }, []);
    const unnamed = install({ origin: 'custom-market', originLabel: 'Acme' }, []);
    const update = { ...unnamed, facts: { kind: 'update', ghostId: 'demo', name: 'Demo', version: '2', previousVersion: '1', added: [],
      removed: [], unchangedCount: 0, builtinOauthClientChanged: false } };
    expect(pluginConsentPresentation(unnamed, t, 'Mac')).toMatchObject({ allowBlocked: true,
      repository: 'plugins.notice.consentSource.repositoryMissingInstall' });
    expect(pluginConsentPresentation(update, t, 'Mac')).toMatchObject({ allowBlocked: true,
      repository: 'plugins.notice.consentSource.repositoryMissingUpdate' });
    expect(pluginConsentPresentation(named, t, 'Mac').allowBlocked).toBe(false);
    const chosen = { kind: 'git' as const, repository: 'github.com/acme/plugins', sourceId: 'SourceA_0123456789abcd' };
    const consented = (sourceId: string) => install({ origin: 'custom-market', originLabel: 'Acme', originSource: { ...chosen, sourceId } }, []);
    const chose = (consent: any) => pluginConsentAllowance({ kind: 'install', deviceId: 'host-1', pluginId: 'custom-market:Acme/demo',
      ghostId: 'demo', version: '1', releaseId: 'release-1', sourceType: 'git-market', source: chosen }, declaredPluginConsent(consent, 'host-1'));
    expect(pluginConsentPresentation(consented(chosen.sourceId), t, 'Mac', chose(consented(chosen.sourceId)))).toMatchObject({ allowBlocked: false, sourceChanged: undefined });
    expect(pluginConsentPresentation(consented('SourceB_0123456789abcd'), t, 'Mac', chose(consented('SourceB_0123456789abcd'))))
      .toMatchObject({ allowBlocked: true, sourceChanged: 'plugins.notice.consentSource.sourceChanged' });
    expect(pluginConsentPresentation(install({}, []), t, 'Mac')).toMatchObject({ allowBlocked: false, repository: undefined });
  });
  it('accepts only a credential-free source identity from the Host', () => {
    const id = 'AbCdEfGhIjKlMnOpQr_-12';
    const receipt = (originSource: unknown) => ({ operationId: 'op', phase: 'confirmation', consent: { requestId: 'r', initiator: 'user',
      origin: 'custom-market', originLabel: 'Acme', originSource, facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '1', permissions: [] } } });
    for (const value of [{ kind: 'local', sourceId: id }, { kind: 'git', repository: 'github.com/acme/plugins', sourceId: id },
      { kind: 'git', repository: 'gitlab.example.com/g/s/plugins', ref: 'v1.2', sourceId: id }])
      expect(parsePluginManagementReceipt(receipt(value), 'op').consent?.originSource).toEqual(value);
    for (const value of [{ kind: 'git', repository: 'https://ghp_x@github.com/acme/plugins', sourceId: id },
      { kind: 'git', repository: 'github.com/acme', sourceId: id }, { kind: 'git', repository: 'github.com/acme/plugins?token=x', sourceId: id },
      { kind: 'local', sourceId: id, path: '/Users/me/market' }, { kind: 'git', repository: 'github.com/a/b', sourceId: id, url: 'x' },
      { kind: 'git', repository: 'github.com/acme/plugins', ref: '--upload-pack=x', sourceId: id },
      { kind: 'git', repository: 'github.com/acme/plugins' }, { kind: 'local' }, { kind: 'local', sourceId: 'short' },
      { kind: 'local', sourceId: id + '=' }, 'github.com/acme/plugins'])
      expect(() => parsePluginManagementReceipt(receipt(value), 'op')).toThrow('INVALID_RESPONSE');
    const item = (extra: Record<string, unknown>) => parsePluginMarketPage({ items: [{ ...detail, installState: 'not-installed', enabled: null,
      sourceType: 'git-market', sourceMarketName: 'Acme', ...extra }] }).items[0]!;
    expect(item({ sourceIdentity: { kind: 'git', repository: 'https://u:p@github.com/a/b', sourceId: id } })).not.toHaveProperty('sourceIdentity');
    expect(item({ sourceIdentity: { kind: 'git', repository: 'github.com/a/b', sourceId: id } }).sourceIdentity)
      .toEqual({ kind: 'git', repository: 'github.com/a/b', sourceId: id });
    expect(item({ installedSourceId: 'not-an-id' })).not.toHaveProperty('installedSourceId');
    expect(item({ installedSourceId: id }).installedSourceId).toBe(id);
  });
  it('words the missing repository information the same way in every language, without implying it comes later', () => {
    const locales = resolve(process.cwd(), 'src/i18n/locales');
    const read = (language: string, file: string, key: string) => key.split('.')
      .reduce((node: any, part) => node?.[part], JSON.parse(readFileSync(resolve(locales, language, `${file}.json`), 'utf8')));
    const keys = [['plugins', 'market.sourceUnverified'], ['plugins', 'market.sourceUnverifiedShort'], ['plugins', 'management.sourceUnverified'],
      ['plugins', 'notice.consentSource.repositoryMissingInstall'], ['plugins', 'notice.consentSource.repositoryMissingUpdate'],
      ['interaction', 'permission.installSourceUnverified']] as const;
    const languages = readdirSync(locales);
    expect(languages).toHaveLength(13);
    for (const language of languages) for (const [file, key] of keys) {
      const value = read(language, file, key);
      expect(typeof value, `${language} ${key}`).toBe('string');
      expect(value, `${language} ${key}`).not.toMatch(/暂|暫|\byet\b|\bnoch\b|\bencore\b|\baún\b|\bainda\b|まだ|아직/i);
    }
    expect(read('zh-CN', 'plugins', 'market.sourceUnverified')).toBe('这台电脑没有提供这个自定义市场的仓库信息，不能从手机安装。请先在那台电脑上更新 Cindy 并刷新这个市场；若仍不行，请直接在电脑上安装。');
    expect(read('zh-CN', 'plugins', 'notice.consentSource.repositoryMissingInstall')).toBe(read('zh-CN', 'plugins', 'market.sourceUnverified'));
    expect(read('zh-CN', 'plugins', 'notice.consentSource.repositoryMissingUpdate')).toBe(read('zh-CN', 'plugins', 'management.sourceUnverified'));
    expect(read('zh-CN', 'plugins', 'management.sourceUnverified')).toContain('若仍不行，请直接在电脑上更新这个插件');
    expect(read('zh-CN', 'plugins', 'market.sourceUnverifiedShort')).toBe('缺少仓库信息，不能从手机安装');
    expect(read('zh-CN', 'interaction', 'permission.installSourceUnverified')).toMatch(/这里只能拒绝，要安装请在电脑上确认。$/);
  });
  it('accepts exactly the source identities the computer accepts and generates', () => {
    const SOURCE_ID = 'AbCdEfGhIjKlMnOpQrStUv';
    for (const valid of [
      { kind: 'git', repository: 'github.com/acme/plugins', sourceId: SOURCE_ID },
      { kind: 'git', repository: 'github.com/acme/plugins', ref: 'main', sourceId: SOURCE_ID },
      { kind: 'local', sourceId: SOURCE_ID },
      { kind: 'git', repository: 'gitlab.example.com/group/sub/plugins', sourceId: SOURCE_ID },
      { kind: 'git', repository: 'mirror.example.test/tenant/plugins', sourceId: SOURCE_ID },
      { kind: 'git', repository: 'mirror.example.test/tenant/plugins', ref: 'release/2026', sourceId: SOURCE_ID },
    ]) expect(isPluginMarketSourceIdentity(valid), JSON.stringify(valid)).toBe(true);
    for (const invalid of [
      null, 'github.com/acme/plugins', { kind: 'local' }, { kind: 'git', repository: 'github.com/acme/plugins' },
      { kind: 'git', repository: 'github.com/acme', sourceId: SOURCE_ID },
      { kind: 'git', repository: 'github.com/acme/plugins', sourceId: `${SOURCE_ID}=` },
      { kind: 'git', repository: 'github.com/acme/plugins', url: 'https://github.com/acme/plugins', sourceId: SOURCE_ID },
      { kind: 'git', repository: 'github.com/acme/plugins', ref: 7, sourceId: SOURCE_ID },
      { kind: 'git', repository: 'github.com/acme/plugins', ref: '-x', sourceId: SOURCE_ID },
      { kind: 'local', path: '/tmp/market', sourceId: SOURCE_ID },
    ]) expect(isPluginMarketSourceIdentity(invalid), JSON.stringify(invalid)).toBe(false);
  });
  it('shows the market detail facts, subtitle and community notice the way the computer does', () => {
    const t = (key: string) => key;
    const item = (extra: Record<string, unknown>) => parsePluginMarketPage({ items: [{ ...detail, installState: 'not-installed',
      enabled: null, version: '1.4.2', author: 'Ada', ...extra }] }).items[0]!;
    const facts = (extra: Record<string, unknown>) => Object.fromEntries(pluginMarketFacts(item(extra), t).map((fact) => [fact.key, fact.value]));
    const official = { sourceType: 'server', scope: 'public', publisherKind: 'official' };
    const community = { sourceType: 'server', scope: 'public', publisherKind: 'personal' };
    const organization = { sourceType: 'server', scope: 'organization', publisherKind: null };
    const custom = { sourceType: 'git-market', scope: 'public', publisherKind: null, sourceMarketName: 'Acme' };
    expect(facts(official)).toEqual({ version: 'v1.4.2', author: 'Ada', source: 'plugins.market.publicInstall', identifier: 'demo' });
    expect(facts(community)).toEqual({ version: 'v1.4.2', source: 'plugins.market.publicInstall', identifier: 'demo' });
    expect(facts(organization)).toMatchObject({ author: 'Ada', source: 'plugins.market.scope.organization' });
    expect(facts(custom)).toMatchObject({ author: 'Ada', source: 'Acme' });
    expect(pluginMarketFacts(item(official), t).map((fact) => fact.key)).toEqual(['version', 'author', 'source', 'identifier']);
    expect(pluginMarketSubtitle(item(official))).toBe('Ada');
    expect(pluginMarketSubtitle(item(community))).toBe('');
    expect([official, community, organization, custom].map((extra) => pluginMarketShowsCommunityNotice(item(extra))))
      .toEqual([false, true, false, false]);
  });
  it('says the public Cindy identity leaves out contact details, not all personal information', () => {
    const locales = resolve(process.cwd(), 'src/i18n/locales');
    const line = (language: string): string =>
      JSON.parse(readFileSync(resolve(locales, language, 'plugins.json'), 'utf8')).management.permissions.networkSecretPublicIdentity;
    expect(line('zh-CN')).toContain('不含邮箱、手机号等联系方式');
    expect(line('zh-TW')).toContain('不含電子郵件、手機號碼等聯絡方式');
    expect(line('en')).toContain('does not include contact details such as your email or phone number');
    expect(line('zh-CN')).not.toContain('个人信息');
    expect(line('zh-TW')).not.toContain('個人資訊');
    expect(line('en')).not.toContain('personal information');
  });
  it('names a plugin update the way the computer does', () => {
    const locales = resolve(process.cwd(), 'src/i18n/locales');
    const plugins = (language: string) => JSON.parse(readFileSync(resolve(locales, language, 'plugins.json'), 'utf8'));
    for (const language of readdirSync(locales)) {
      const updateTo: string = plugins(language).management.updateTo;
      expect(updateTo, language).toContain('v{{version}}');
      expect(plugins(language).management, language).not.toHaveProperty('update');
      expect(JSON.stringify(plugins(language)), language).not.toMatch(/升级|升級|升之|其升/);
    }
    expect(plugins('zh-CN').management.updateTo).toBe('更新到 v{{version}}');
    expect(plugins('en').management.updateTo).toBe('Update to v{{version}}');
    expect(plugins('zh-CN').management.sourceUnverified).toContain('请直接在电脑上更新这个插件');
    expect(plugins('en').management.sourceUnverified).toContain('update the plugin on the computer');
  });
  it('keeps a 256-character repository whole from the receipt to the confirmation line', () => {
    const repository = 'github.com/' + 'o'.repeat(100) + '/' + 'r'.repeat(100) + '/' + 'p'.repeat(43);
    expect(repository).toHaveLength(256);
    const parsed = parsePluginManagementReceipt({ operationId: 'op', phase: 'confirmation', consent: {
      requestId: 'r', origin: 'custom-market', originLabel: 'Acme', initiator: 'user',
      originSource: { kind: 'git', repository, sourceId: 'DemoGitMarketSource001' },
      facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '1', permissions: [] } } }, 'op');
    const t = (key: string, args?: Record<string, unknown>) => args ? `${key}|${args.repository ?? ''}` : key;
    expect(pluginConsentPresentation(parsed.consent!, t as any, 'Mac').repository).toBe(`plugins.notice.consentSource.repository|${repository}`);
  });
  it('marks only a non-official market item without a usable identity as missing its repository', () => {
    const id = 'DemoGitMarketSource001';
    const item = (extra: Record<string, unknown>) => parsePluginMarketPage({ items: [{ ...detail, installState: 'not-installed', enabled: null,
      sourceMarketName: 'Acme', ...extra }] }).items[0]!;
    expect(pluginMarketSourceUnverified(item({ sourceType: 'server' }))).toBe(false);
    expect(pluginMarketSourceUnverified(item({ sourceType: 'git-market' }))).toBe(true);
    expect(pluginMarketSourceUnverified(item({ sourceType: 'git-market', sourceIdentity: { kind: 'git', repository: 'https://u:p@github.com/a/b', sourceId: id } }))).toBe(true);
    expect(pluginMarketSourceUnverified(item({ sourceType: 'git-market', sourceIdentity: { kind: 'git', repository: 'github.com/a/b', sourceId: id } }))).toBe(false);
    expect(pluginMarketSourceUnverified(item({ sourceType: 'git-market', sourceIdentity: { kind: 'local', sourceId: id } }))).toBe(false);
  });
  it('keeps only a well-formed installed operation id from the Host', () => {
    const uuid = '12345678-1234-4123-8123-123456789abc';
    const item = (extra: Record<string, unknown>) => parsePluginMarketPage({ items: [{ ...detail, installState: 'installed', enabled: true, ...extra }] }).items[0]!;
    expect(item({ installedOperationId: uuid }).installedOperationId).toBe(uuid);
    expect(item({ installedOperationId: 'a'.repeat(128) }).installedOperationId).toBe('a'.repeat(128));
    for (const value of ['short7!', 'abcdefg', 'a'.repeat(129), 'has space ok', 'semi;colon', 12345678, null])
      expect(item({ installedOperationId: value })).not.toHaveProperty('installedOperationId');
    expect(parsePluginManagementDetail({ ...detail, installState: 'installed', installedOperationId: uuid }).installedOperationId).toBe(uuid);
    expect(parsePluginManagementDetail({ ...detail, installState: 'installed', installedOperationId: 'bad id' })).not.toHaveProperty('installedOperationId');
  });
  it('compares source identities on every key, sourceId included', () => {
    const a = 'SourceA_0123456789abcd', b = 'SourceB_0123456789abcd';
    expect(samePluginMarketSourceIdentity({ kind: 'local', sourceId: a }, { kind: 'local', sourceId: a })).toBe(true);
    expect(samePluginMarketSourceIdentity({ kind: 'local', sourceId: a }, { kind: 'local', sourceId: b })).toBe(false);
    const git = { kind: 'git' as const, repository: 'github.com/acme/plugins', sourceId: a };
    expect(samePluginMarketSourceIdentity(git, { ...git })).toBe(true);
    expect(samePluginMarketSourceIdentity(git, { ...git, sourceId: b })).toBe(false);
    expect(samePluginMarketSourceIdentity(git, { ...git, ref: 'main' })).toBe(false);
    expect(samePluginMarketSourceIdentity(git, undefined)).toBe(false);
  });
  it('says when a custom-market update comes from another source than the installed version', () => {
    const id = 'SourceA_0123456789abcd';
    const receipt = (originSourceChanged: unknown, kind = 'update') => ({ operationId: 'op', phase: 'confirmation', consent: {
      requestId: 'r', initiator: 'user', origin: 'custom-market', originLabel: 'Acme', originSource: { kind: 'local', sourceId: id },
      ...(originSourceChanged === undefined ? {} : { originSourceChanged }),
      facts: kind === 'update' ? { kind: 'update', ghostId: 'demo', name: 'Demo', version: '2', previousVersion: '1', added: [], removed: [],
        unchangedCount: 1, builtinOauthClientChanged: false } : { kind: 'install', ghostId: 'demo', name: 'Demo', version: '1', permissions: [] } } });
    const consent = parsePluginManagementReceipt(receipt(true), 'op').consent!;
    expect(consent.originSourceChanged).toBe(true);
    expect(pluginConsentPresentation(consent, t, 'Mac').originSourceChanged).toBe('plugins.notice.consentSource.sourceChangedIsolated');
    expect(pluginConsentPresentation(parsePluginManagementReceipt(receipt(undefined), 'op').consent!, t, 'Mac').originSourceChanged).toBeUndefined();
    expect(pluginConsentPresentation(parsePluginManagementReceipt(receipt(true, 'install'), 'op').consent!, t, 'Mac').originSourceChanged)
      .toBe('plugins.notice.consentSource.sourceChangedIsolated');
    for (const value of [false, 'true', 1]) expect(() => parsePluginManagementReceipt(receipt(value), 'op')).toThrow('INVALID_RESPONSE');
  });
  it('accepts the community flag only as true', () => {
    const receipt = (communityMarket: unknown) => ({ operationId: 'op', phase: 'confirmation', consent: { requestId: 'r', initiator: 'user',
      origin: 'market', ...(communityMarket === undefined ? {} : { communityMarket }), facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '1', permissions: [] } } });
    expect(parsePluginManagementReceipt(receipt(true), 'op').consent?.communityMarket).toBe(true);
    expect(parsePluginManagementReceipt(receipt(undefined), 'op').consent?.communityMarket).toBeUndefined();
    for (const value of ['true', 1, false, null]) expect(() => parsePluginManagementReceipt(receipt(value), 'op')).toThrow('INVALID_RESPONSE');
  });
});

describe('whether a finished operation is proven done on the computer now', () => {
  const finished = (entry: 'market-install' | 'update' | 'page-approval' | 'uninstall' | 'enable' | 'task-settings', instanceKey?: string) =>
    ({ operationId: 'operation-1', entry, who: { instanceKey }, detail: entry === 'market-install' || entry === 'update' ? detail : undefined });
  const updated: ManagedPlugin = { ...plugin, manifest: { ...plugin.manifest, version: '2' } };
  const facts = (situation: HostInstallSituation) => hostInstallFacts(situation, { operationId: 'operation-1',
    target: { ...detail, installState: 'installed' }, instance: updated, next: { releaseId: 'release-3', version: '3' } });
  const expected: Record<HostInstallSituation, ReturnType<typeof pluginOperationOpens>> = {
    own: { open: true, instanceKey: '_root__demo' },
    catalogAdvanced: { open: true, instanceKey: '_root__demo' },
    localReinstall: { open: false, reason: 'unconfirmed' },
    otherControllerReinstall: { open: false, reason: 'unconfirmed' },
    bindingLost: { open: false, reason: 'unconfirmed' },
    otherControllerUpdate: { open: false, reason: 'unconfirmed' },
    olderHost: { open: false, reason: 'legacy' },
    uninstalled: { open: false, reason: 'gone' },
  };
  it.each(HOST_INSTALL_SITUATIONS.flatMap((situation) => (['market-install', 'update'] as const).map((entry) => [situation, entry] as const)))(
    '%s, %s', (situation, entry) => {
      const { ghosts, record } = facts(situation);
      const parsed = parsePluginManagementDetail({ ...record, manifest: { ...manifest, version: record.version } });
      for (const market of [[record], record, parsed])
        expect(pluginOperationOpens(finished(entry, '_root__demo'), { ghosts, market })).toEqual(expected[situation]);
    });
  it.each([['own', { open: true, instanceKey: 'weather-chip' }], ['unattributed', { open: false, reason: 'unconfirmed' }],
    ['olderHost', { open: false, reason: 'legacy' }]] as const)('contract V2.10 sample %s', (name, opens) => {
    const sample = CONTRACT_SAMPLES[name];
    const target = { ...sample, releaseId: 'custom:Acme%20Team%20Plugins:weather-chip:2.0.0', version: '2.0.0' };
    const ghost: ManagedPlugin = { ...plugin, instanceKey: 'weather-chip', manifest: { ...plugin.manifest, id: 'weather-chip', version: '2.0.0' } };
    const operation = { operationId: CONTRACT_SAMPLE_OPERATION_ID, entry: 'market-install' as const, who: {}, detail: target };
    const parsed = parsePluginManagementDetail({ ...detail, ...sample, manifest: { ...manifest, id: 'weather-chip', version: sample.version } });
    expect(pluginOperationOpens(operation, { ghosts: [ghost], market: parsed })).toEqual(opens);
  });
  it.each([
    ['server item, server catalog unread', { unavailableReason: 'fetch failed' }, 'server', null, true],
    ['server item, organization access error', { organizationAccessError: 'forbidden' }, 'server', null, true],
    ['server item, an unrelated custom market unread', { unavailableCustomSourceNames: ['Team'] }, 'server', null, false],
    ['custom item, its own market unread', { unavailableCustomSourceNames: ['Team'] }, 'git-market', 'Team', true],
    ['custom item, another custom market unread', { unavailableCustomSourceNames: ['Other'] }, 'git-market', 'Team', false],
    ['custom item, server catalog unread', { unavailableReason: 'fetch failed' }, 'local-market', 'Team', false],
    ['any item while the computer switches accounts', { unavailableReason: 'session-switching' }, 'git-market', 'Team', true],
    ['no item: any marker', { unavailableCustomSourceNames: ['Team'] }, undefined, undefined, true],
  ] as const)('the market part read for an item is incomplete only by its own source: %s', (_name, marker, sourceType, sourceMarketName, incomplete) => {
    const market = { unavailableReason: null, unavailableCustomSourceNames: [], ...marker };
    expect(pluginMarketIncomplete(market, sourceType ? { sourceType, sourceMarketName } : undefined)).toBe(incomplete);
  });
  it.each([['own', { open: true, instanceKey: '_root__server-plugin' }], ['other', { open: false, reason: 'unconfirmed' }]] as const)(
    'contract V2.10 official-market sample, read by %s', (name, opens) => {
      expect(Object.keys(CONTRACT_OFFICIAL_SAMPLES.before)).not.toContain('namespace');
      expect(JSON.stringify(CONTRACT_OFFICIAL_SAMPLES[name])).toBe(CONTRACT_OFFICIAL_SAMPLE_TEXT[name]);
      const officialManifest = { ...manifest, id: 'server-plugin', version: '1.0.0' };
      const before = parsePluginManagementDetail({ ...detail, ...CONTRACT_OFFICIAL_SAMPLES.before, manifest: officialManifest });
      const record = parsePluginManagementDetail({ ...detail, ...CONTRACT_OFFICIAL_SAMPLES[name], manifest: officialManifest });
      const root: ManagedPlugin = { ...plugin, instanceKey: '_root__server-plugin', namespace: null, manifest: { ...plugin.manifest, id: 'server-plugin', version: '1.0.0' } };
      const operation = { operationId: CONTRACT_SAMPLE_OPERATION_ID, entry: 'market-install' as const, who: {}, detail: before };
      expect(pluginOperationOpens(operation, { ghosts: [root], market: [record] })).toEqual(opens);
    });
  it.each(secondShapes('operation-1'))('② %s', (_name, fields) => {
    const parsed = parsePluginManagementDetail({ ...detail, installState: 'update-available', ...fields });
    expect(pluginOperationOpens(finished('market-install'), { ghosts: [updated], market: parsed })).toEqual({ open: false, reason: 'unconfirmed' });
    const { manifest: _manifest, ...summary } = detail;
    const [item] = parsePluginMarketPage({ items: [{ ...summary, installState: 'update-available', ...fields }] }).items;
    expect(pluginOperationOpens(finished('market-install'), { ghosts: [updated], market: item })).toEqual({ open: false, reason: 'unconfirmed' });
  });
  it.each([
    ['the same name in another namespace', [{ ...updated, instanceKey: 'team__demo', namespace: 'team' }],
      [{ ...detail, namespace: 'team', installState: 'installed' as const, installedOperationId: 'operation-1', installedOperationAttribution: 'self' as const }], 'unconfirmed'],
    ['no record of it, an instance there', [updated], [], 'unread'],
    ['a record saying not installed, an instance there', [updated], [{ ...detail, installState: 'not-installed' as const }], 'unconfirmed'],
    ['no record of it, no instance', [], [], 'gone'],
    ['a conflict', [updated], [{ ...detail, installState: 'conflict' as const }], 'unconfirmed'],
  ] as const)('install: %s', (_name, ghosts, market, reason) => {
    expect(pluginOperationOpens(finished('market-install'), { ghosts, market })).toEqual({ open: false, reason });
  });
  it.each([
    ['control: the computer\'s ① record for the root', [{ ...detail, namespace: null, installState: 'installed' as const, installedOperationId: 'operation-1', installedOperationAttribution: 'self' as const }]],
    ['a record saying not installed', [{ ...detail, namespace: undefined, installState: 'not-installed' as const }]],
    ['no record of it', []],
  ] as const)('install of an item without a namespace; only an instance of the same id in another namespace is there; %s: gone', (_name, market) => {
    const { namespace: _omitted, ...before } = detail;
    const team = { ...updated, instanceKey: 'team__demo', namespace: 'team' };
    expect(pluginOperationOpens({ ...finished('market-install'), detail: before }, { ghosts: [team], market: market as any })).toEqual({ open: false, reason: 'gone' });
  });
  it('install: neither the item nor the computer\'s ① record carries a namespace: the root instance opens', () => {
    const { namespace: _omitted, ...before } = detail;
    const own = { ...before, installState: 'installed' as const, installedOperationId: 'operation-1', installedOperationAttribution: 'self' as const };
    const root = { ...updated, instanceKey: '_root__demo', namespace: null };
    expect(pluginOperationOpens({ ...finished('market-install'), detail: before }, { ghosts: [root], market: [own] as any })).toEqual({ open: true, instanceKey: '_root__demo' });
  });
  it('install: what a response does name about the plugin decides, whatever else it left out', () => {
    const own = { ...detail, installState: 'installed' as const, installedOperationId: 'operation-1', installedOperationAttribution: 'self' as const };
    const other = { ...detail, pluginId: 'market/other', ghostId: 'other', name: 'Other', installState: 'installed' as const };
    expect(pluginOperationOpens(finished('market-install'), { ghosts: [updated], market: [other, own] })).toEqual({ open: true, instanceKey: updated.instanceKey });
    expect(pluginOperationOpens(finished('market-install'), { ghosts: [updated], market: [other] })).toEqual({ open: false, reason: 'unread' });
    expect(pluginOperationOpens(finished('market-install'), { ghosts: [], market: [other] })).toEqual({ open: false, reason: 'gone' });
  });
  it('install: the item read before the install has no namespace; the record beside the instance has the root one', () => {
    const { namespace: _omitted, ...before } = detail;
    const root = { ...updated, instanceKey: '_root__demo', namespace: null };
    const own = { ...detail, namespace: null, installState: 'installed' as const, installedOperationId: 'operation-1', installedOperationAttribution: 'self' as const };
    const operation = { ...finished('market-install'), detail: before };
    expect(pluginOperationOpens(operation, { ghosts: [root], market: [own] })).toEqual({ open: true, instanceKey: '_root__demo' });
    expect(pluginOperationOpens(operation, { ghosts: [{ ...root, instanceKey: 'team__demo', namespace: 'team' }], market: [own] })).toEqual({ open: false, reason: 'gone' });
    expect(pluginOperationOpens(operation, { ghosts: [root], market: [{ ...own, installedOperationId: undefined, installedOperationAttribution: 'unattributed' as const }] }))
      .toEqual({ open: false, reason: 'unconfirmed' });
    const { namespace: _none, ...older } = { ...updated, instanceKey: 'demo' };
    expect(pluginOperationOpens(operation, { ghosts: [older as ManagedPlugin, root], market: [own] })).toEqual({ open: true, instanceKey: '_root__demo' });
  });
  it('contract case 7b: the old simulator migrated by this device opens; another device keeps the result without Open', () => {
    const target = { ...detail, pluginId: 'market/cindy-simulator', ghostId: 'cindy-simulator', installState: 'installed' as const };
    const migrated: ManagedPlugin = { ...plugin, instanceKey: '_root__cindy-simulator', manifest: { ...manifest, id: 'cindy-simulator' } };
    const old: ManagedPlugin = { ...plugin, instanceKey: '_root__baguette-simulator', manifest: { ...manifest, id: 'baguette-simulator' } };
    expect(marketItemMatchesPlugin(target, old)).toBe(false);
    const install = { operationId: 'op-0000000000000001', entry: 'market-install' as const, who: {}, detail: target };
    const read = (fields: Record<string, unknown>) => parsePluginManagementDetail({ ...target, ...fields, manifest: { ...manifest, id: 'cindy-simulator' } });
    expect(pluginOperationOpens(install, { ghosts: [migrated], market: read({ installedOperationAttribution: 'self', installedOperationId: 'op-0000000000000001' }) }))
      .toEqual({ open: true, instanceKey: '_root__cindy-simulator' });
    expect(pluginOperationOpens(install, { ghosts: [migrated], market: read({ installedOperationAttribution: 'unattributed' }) }))
      .toEqual({ open: false, reason: 'unconfirmed' });
  });
  it('update: another instance of the plugin with its own gone', () => {
    const { record } = facts('own');
    expect(pluginOperationOpens(finished('update', '_root__demo'), { ghosts: [{ ...updated, instanceKey: 'demo-copy' }], market: [record] }))
      .toEqual({ open: false, reason: 'gone' });
  });
  it('page approval: its own instance with its pages approved now', () => {
    const approved = { ...plugin, uiCapabilityApproved: true as const };
    expect(pluginOperationOpens(finished('page-approval', '_root__demo'), { ghosts: [approved] })).toEqual({ open: true, instanceKey: '_root__demo' });
    expect(pluginOperationOpens(finished('page-approval', '_root__demo'), { ghosts: [plugin] })).toEqual({ open: false, reason: 'unconfirmed' });
    expect(pluginOperationOpens(finished('page-approval', 'demo-copy'), { ghosts: [approved] })).toEqual({ open: false, reason: 'gone' });
  });
  it('page approval: another install under the same key, its pages approved too, is not this approval', () => {
    const target = pluginApprovalToken(plugin);
    const approvedA = { ...plugin, uiCapabilityApproved: true as const };
    const approvedB = { ...approvedA, approval: { state: 'approved' as const, revision: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } };
    const approval = { ...finished('page-approval', '_root__demo'), target };
    expect(pluginOperationOpens(approval, { ghosts: [approvedA] })).toEqual({ open: true, instanceKey: '_root__demo' });
    expect(pluginOperationOpens(approval, { ghosts: [approvedB] })).toEqual({ open: false, reason: 'unconfirmed' });
  });
  it.each(['uninstall', 'enable', 'task-settings'] as const)('%s never opens one', (entry) => {
    expect(pluginOperationOpens(finished(entry, '_root__demo'), { ghosts: [updated] })).toMatchObject({ open: false });
  });
});

describe('whether a consent can be allowed', () => {
  const git = { kind: 'git' as const, repository: 'github.com/acme/plugins', ref: 'main', sourceId: 'SourceA_0123456789abcd' };
  const chosen = { kind: 'update' as const, deviceId: 'host-1', pluginId: 'custom:Acme/demo', ghostId: 'demo', version: '2',
    releaseId: 'release-2', sourceType: 'git-market' as const, source: git };
  const declared = { deviceId: 'host-1', ghostId: 'demo', version: '2', kind: 'update' as const, origin: 'custom-market' as const, source: git };
  it('allows exactly what was chosen', () => {
    expect(pluginConsentAllowance(chosen, declared)).toEqual({ allow: true, sourceSwitch: false });
    expect(pluginConsentAllowance(chosen, { ...declared, kind: 'install', originSourceChanged: true })).toEqual({ allow: true, sourceSwitch: true });
  });
  it.each([
    ['another computer', { deviceId: 'host-2' }, 'changed', 'deviceId'],
    ['another plugin', { ghostId: 'other' }, 'changed', 'ghostId'],
    ['another version', { version: '3' }, 'changed', 'version'],
    ['a first install for an update', { kind: 'install' as const }, 'changed', 'kind'],
    ['an update marked as a source switch', { originSourceChanged: true }, 'changed', 'kind'],
    ['a page approval for an update', { purpose: 'ui-capability' as const }, 'changed', 'purpose'],
    ['the server market (another source type)', { origin: 'market' as const, source: undefined }, 'source-changed', 'sourceType'],
    ['a local file (another source type)', { origin: 'local-file' as const, source: undefined }, 'source-changed', 'sourceType'],
    ['a local folder for a Git market (another source kind)', { source: { kind: 'local' as const, sourceId: git.sourceId } }, 'source-changed', 'sourceType'],
    ['another repository', { source: { ...git, repository: 'github.com/other/plugins' } }, 'source-changed', 'source'],
    ['another ref', { source: { ...git, ref: 'next' } }, 'source-changed', 'source'],
    ['no ref', { source: { kind: 'git' as const, repository: git.repository, sourceId: git.sourceId } }, 'source-changed', 'source'],
    ['another source id', { source: { ...git, sourceId: 'SourceB_0123456789abcd' } }, 'source-changed', 'source'],
    ['no source', { source: undefined }, 'source-unverified', 'source'],
    ['a malformed source', { sourceMalformed: true }, 'source-unverified', 'source'],
  ] as const)('refuses %s', (_name, change, reason, field) => {
    expect(pluginConsentAllowance(chosen, { ...declared, ...change })).toEqual({ allow: false, reason, field });
  });
  it('a first install takes no source switch; the server market asks for the market origin; a page approval its purpose', () => {
    const install = { ...chosen, kind: 'install' as const };
    expect(pluginConsentAllowance(install, { ...declared, kind: 'install' })).toEqual({ allow: true, sourceSwitch: false });
    expect(pluginConsentAllowance(install, { ...declared, kind: 'install', originSourceChanged: true })).toMatchObject({ allow: false, field: 'kind' });
    const server = { ...chosen, sourceType: 'server' as const, source: null };
    expect(pluginConsentAllowance(server, { ...declared, origin: 'market', source: undefined })).toEqual({ allow: true, sourceSwitch: false });
    expect(pluginConsentAllowance(server, declared)).toMatchObject({ allow: false, reason: 'source-changed', field: 'sourceType' });
    const pages = { kind: 'ui-capability' as const, deviceId: 'host-1', ghostId: 'demo', version: '1' };
    expect(pluginConsentAllowance(pages, { deviceId: 'host-1', ghostId: 'demo', version: '1', kind: 'update', purpose: 'ui-capability', origin: 'local-file' }))
      .toEqual({ allow: true, sourceSwitch: false });
    expect(pluginConsentAllowance(pages, { deviceId: 'host-1', ghostId: 'demo', version: '1', kind: 'update', origin: 'local-file' }))
      .toMatchObject({ allow: false, field: 'purpose' });
  });
  it('without a choice (an Agent task card, a prompt started elsewhere) only the declaration rules apply', () => {
    expect(pluginConsentAllowance(null, declaredTaskCardConsent({ ghost_id: 'demo', version: '1', operation: 'install', origin: 'market' }, 'host-1'))).toMatchObject({ allow: true });
    expect(pluginConsentAllowance(null, declaredTaskCardConsent({ ghost_id: 'demo', version: '1', operation: 'install' }, 'host-1'))).toMatchObject({ allow: false, field: 'origin' });
    expect(pluginConsentAllowance(null, declaredTaskCardConsent({ ghost_id: 'demo', version: '1', operation: 'update' }, 'host-1'))).toMatchObject({ allow: true });
    expect(pluginConsentAllowance(null, declaredTaskCardConsent({ operation: 'update', origin: 'custom-market' }, 'host-1'))).toMatchObject({ allow: false, reason: 'source-unverified' });
    expect(pluginConsentAllowance(null, declaredTaskCardConsent({ operation: 'update', origin: 'custom-market', source: { kind: 'git', sourceId: 'x' } }, 'host-1')))
      .toMatchObject({ allow: false, reason: 'source-unverified' });
  });
});

describe('the controller writes Allow only for a consent that declares what was chosen', () => {
  it.each([
    ['another source type', { origin: 'custom-market', originLabel: 'Team', originSource: { kind: 'git', repository: 'github.com/acme/market', sourceId: 'SourceA_0123456789abcd' } }, 'PLUGIN_SOURCE_CHANGED'],
    ['a first install for the update chosen', { facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '2', permissions: [] } }, 'PLUGIN_CONSENT_CHANGED'],
    ['another version', { facts: { ...(confirmation().consent!.facts), version: '3' } }, 'PLUGIN_CONSENT_CHANGED'],
  ] as const)('%s', async (_name, change, code) => {
    const h = host((request) => request.actionId === 'management:begin'
      ? { ...confirmation(), consent: { ...confirmation().consent!, ...change } } : receipt('running'));
    const c = controller(h.client); await c.refresh();
    await c.install(detail, plugin);
    expect(c.getState().outcome).toBe('confirmation');
    await c.answer(true);
    expect(h.requests.filter((r) => r.actionId === 'management:answer')).toEqual([]);
    expect(c.getState()).toMatchObject({ outcome: 'confirmation', errorCode: code, busy: false });
    await c.answer(false);
    expect(h.requests.filter((r) => r.actionId === 'management:answer').map((r) => r.input.confirmed)).toEqual([false]);
  });
});
