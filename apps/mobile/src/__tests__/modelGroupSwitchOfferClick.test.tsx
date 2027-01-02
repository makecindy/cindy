// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as React from 'react';
import { act, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveAgentCapability } from '@cindy/model-providers/unified-selection';
import { i18n } from '@/i18n';
import { __testing as authOwnerTesting } from '@/auth/authOwnerGeneration';
import { clearAllDeviceProviders } from '@/device-link/deviceProvidersCache';
import { resetDeviceResponsivenessTracking } from '@/device-link/unresponsiveDevicesStore';
import { revokedDevicesStore, useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { resetAgentCapabilitiesCache } from '@/session/agentCapabilitiesCache';
import { modelSelectionCapabilityReader } from '@/session/modelSelectionCapabilities';
import { parseHostModelGroupSwitchOffer, type HostModelGroupSwitchOffer } from '@/session/hostModelGroups';
import * as remoteCatalogs from '@/session/remoteAgentCatalogs';
import { reservedQuotaOffer } from '@/session/reservedQuotaOffer';
import { resolveAgentLocationPick } from '@/session/sessionAgentSwitch';
import { SessionTailBanner } from '@/session/SessionTailBanner';
import { switchOfferCatalogProviders, switchOfferStillCurrent } from '@/session/switchOfferCatalog';
import { clearRemoteAgentCatalogRefreshCooldowns, useRemoteAgentCatalogs } from '@/session/useRemoteAgentCatalogs';

const link = vi.hoisted(() => ({
  invoke: vi.fn(),
  openLink: vi.fn(async () => undefined),
  readDeviceList: vi.fn(),
  connectionEpoch: 1,
  rosterVersion: 0,
  recoveringDeviceIds: new Set<string>(),
  providerShareCatalogVersions: {} as Record<string, number>,
  status: 'online' as const,
  presenceVersion: 1,
  getPresenceAvailability: vi.fn((_deviceId: string): boolean | null => null),
}));
const auth = vi.hoisted(() => ({ accountGeneration: 1 }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => link }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = (tag: string) => ({ children, onPress, disabled, testID }: {
    children?: ReactNode; onPress?: () => void; disabled?: boolean; testID?: string;
  }) => createElement(tag, { onClick: onPress, disabled, 'data-testid': testID }, children);
  return {
    View: view('div'), Text: view('span'), Pressable: view('button'), ActivityIndicator: () => null,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Alert: { alert: vi.fn() }, Platform: { OS: 'android' },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('lucide-react-native', () => ({ Clock3: () => null, Pause: () => null, Play: () => null, CircleAlert: () => null, Split: () => null, X: () => null, ChevronRight: () => null, ChevronDown: () => null, Stethoscope: () => null, Info: () => null }));
vi.mock('@/session/NoticeExplainSheet', () => ({ NoticeExplainSheet: () => null, NoticeExplainButton: () => null }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});

const NAMES = new Set(['selectUnifiedComposerModel', 'loadComposerAgentCapabilities', 'applyModelGroupSwitchOffer',
  'switchOfferRemoteDeviceId', 'switchOfferKeepDeviceIds', 'switchOfferRemoteCatalogs',
  'switchOfferScope', 'liveSwitchOfferRef', 'switchOfferApplyingRef', 'tailBannerBusy']);
const file = ts.createSourceFile('session.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const picked: string[] = [];
let bannerJsx = '';
function visit(node: ts.Node) {
  if (ts.isVariableStatement(node)
    && node.declarationList.declarations.some((item) => ts.isIdentifier(item.name) ? NAMES.has(item.name.text)
      : ts.isArrayBindingPattern(item.name) && item.name.elements.some((element) =>
        ts.isBindingElement(element) && ts.isIdentifier(element.name) && NAMES.has(element.name.text)))) {
    picked.push(node.getText(file));
    return;
  }
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(file) === 'SessionTailBanner') {
    bannerJsx = node.getText(file);
    return;
  }
  if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(file) === 'useLayoutEffect') {
    let assigns = false;
    const inspect = (child: ts.Node) => {
      if (ts.isIdentifier(child) && child.text === 'liveSwitchOfferRef') assigns = true;
      ts.forEachChild(child, inspect);
    };
    inspect(node);
    if (assigns) picked.push(node.getText(file));
    return;
  }
  ts.forEachChild(node, visit);
}
visit(file);
const compiled = ts.transpileModule(`${picked.join('\n')}
return { applyModelGroupSwitchOffer, switchOfferRemoteCatalogs, setTailBannerBusy, banner: ${bannerJsx} };`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;

const model = { id: 'backup-model', name: 'Backup model', contextWindow: 200_000, efforts: ['high'] };
const provider = (extra: Record<string, unknown> = {}, modelExtra: Record<string, unknown> = {}) => ({
  id: 'backup', name: 'Backup source', agents: ['codex'], connected: true, remoteInvocationEnabled: true,
  models: { codex: [{ ...model, ...modelExtra }] }, routing: { codex: {} }, ...extra,
});
const device = (deviceId: string, extra: Record<string, unknown> = {}) => ({
  deviceId, name: deviceId, platform: 'win32', appVersion: '1.0.0', lastSeenAt: null,
  online: true, busy: false, remoteControlEnabled: true, isSelf: false, ...extra,
});
const makeOffer = (extra: Record<string, unknown> = {}) => parseHostModelGroupSwitchOffer({
  selection: { type: 'route', id: 'route-1' }, groupName: 'Group', agentKind: 'codex', providerId: 'backup',
  model: 'backup-model', modelName: 'Backup model', sourceName: 'Backup source', agentDeviceId: 'studio', effort: 'high', ...extra,
})!;

let root: Root;
let host: HTMLDivElement;
let view: { applyModelGroupSwitchOffer(offer: HostModelGroupSwitchOffer, source: 'queue' | 'tail'): Promise<void>;
  switchOfferRemoteCatalogs: remoteCatalogs.RemoteAgentCatalog[]; regular: remoteCatalogs.RemoteAgentCatalog[];
  setTailBannerBusy(busy: boolean): void; banner: React.ReactElement };
let state: { offer: HostModelGroupSwitchOffer | null; deviceId: string; sessionId: string; movable: boolean };
const write = vi.fn(async (_intent: unknown, _options?: unknown) => true);
const bind = vi.fn(async (_input: unknown) => undefined);
const continueTail = vi.fn(async () => undefined);
const readCapabilities = vi.fn(async (_agent: string): Promise<unknown> => ({}));
const hostCapabilities = vi.fn();
const setComposerModel = vi.fn();
const lastKnown = { current: { deviceId: 'controlled', byCatalogKey: new Map() } };
const deviceIdRef = { current: 'controlled' };
const maker = { getCapabilities: hostCapabilities, bindModelGroupSession: bind };
const inFlight = { current: 0 };
const noop = () => undefined;
const empty: never[] = [];
const tailBannerState = { kind: 'error-tail', clientId: 'error-1', text: 'The upstream service is overloaded.', continueKind: 'error', retryable: true };

function Screen() {
  const regular = useRemoteAgentCatalogs({ enabled: false, controlledDeviceId: state.deviceId, keepDeviceIds: empty, keepOnly: true });
  deviceIdRef.current = state.deviceId;
  const env: Record<string, unknown> = {
    React, useCallback, useLayoutEffect, useMemo, useRef, useState, ...remoteCatalogs, switchOfferCatalogProviders, switchOfferStillCurrent, useRemoteAgentCatalogs, resolveAgentCapability, resolveAgentLocationPick,
    auth, revokedDevices: useRevokedDevices(), EMPTY_PROVIDER_VIEWS: empty,
    deviceId: state.deviceId, sessionId: state.sessionId, deviceIdRef, isSharedTaskPeer: () => false,
    sessionModelGroupSwitchOffer: state.offer, remoteAgentCatalogs: regular,
    canUseRemoteSessionControls: true, canConfigureSessionModel: true, controlBusy: false,
    currentSession: { id: state.sessionId, agentKind: 'codex', model: 'old-model', agentDeviceId: null },
    composerDeviceProviders: { providers: empty }, lastKnownCatalogProvidersRef: lastKnown,
    normalizeMobileAgentCapabilities: (value: unknown) => value, orcaRemoteAgentDeviceId: null,
    modelSelectionCapabilityReader,
    executionMakerForDevice: () => ({ getCapabilities: readCapabilities }), maker,
    agentLocationMovable: state.movable, pluginEngineTask: false, sessionAgentKind: 'codex', sessionAgentSwitchSupported: true,
    modelSelectionUsesWindowIntent: false, orcaModelSelectionUsesIntent: false, canStageModelWindowSelection: () => true,
    writeSessionAgentSwitchIntent: write, setComposerModel, runControlAction: (action: () => unknown) => action(),
    agentSwitchIntent: null, pluginEngineSwitchIntent: null, setModelSheetAgentKind: noop, noteSafetyRefusalModelSwitched: noop,
    safetySwitchInFlightCountRef: inFlight, modelPickSeqRef: { current: 0 }, setSafetySwitchSettledSeq: noop,
    updateSafetyRefusalEpisode: noop, disarmSafetyRefusalAutoRetry: noop, currentRecoveryClientId: null,
    inputProjection: {}, selectComposerPluginEngine: noop, isPluginEngineEffort: () => false,
    activeSafetyRefusalRef: { current: null }, continueTailBanner: continueTail, retryQueueErrorWithRecovery: noop,
    canContinueError: false, continueQueueError: noop,
    reservedQuotaOffer, continueWithReservedQuota: noop,
    SessionTailBanner, tailBannerState, t: i18n.t.bind(i18n), currentPluginEngine: null, historyRecoveryBusy: false,
    errorProviderName: () => null, pluginGroupSwitchOffer: null, applyPluginGroupSwitch: noop,
    formatSwitchOfferLabel: () => 'Use backup model', openSafetySwitchModelPicker: noop, modelSwitchedSinceRefusal: false,
    canRecoverHistory: false, recoverReadableHistory: noop, dismissTailBanner: noop, canDiagnoseError: false, handleDiagnoseError: noop,
  };
  view = { ...new Function(...Object.keys(env), compiled)(...Object.values(env)), regular };
  return view.banner;
}

async function render() {
  await act(async () => { root.render(<Screen />); });
  for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); });
}
async function click(offer = state.offer!) {
  await act(async () => { await view.applyModelGroupSwitchOffer(offer, 'tail'); });
}
const bannerButton = (id: 'modelGroupSwitch' | 'continue') =>
  host.querySelector<HTMLButtonElement>(`[data-testid="session.tailBanner.${id}"]`)!;
function expectNothingSent() {
  expect(write).not.toHaveBeenCalled();
  expect(setComposerModel).not.toHaveBeenCalled();
  expect(bind).not.toHaveBeenCalled();
  expect(continueTail).not.toHaveBeenCalled();
}
const serve = (payload: Record<string, unknown>) => {
  link.invoke.mockImplementation(async (deviceId: string, channel: string) => {
    if (channel === 'maker:provider:list' && deviceId === 'studio') return payload;
    return { shares: [] };
  });
};
function deferCapabilities() {
  let finish!: (value: unknown) => void;
  readCapabilities.mockImplementationOnce(() => new Promise((done) => { finish = done; }));
  return () => finish({});
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage('zh-CN');
  authOwnerTesting.reset();
  clearAllDeviceProviders();
  clearRemoteAgentCatalogRefreshCooldowns();
  resetDeviceResponsivenessTracking();
  revokedDevicesStore.clearAll();
  auth.accountGeneration = 1;
  lastKnown.current.byCatalogKey.clear();
  state = { offer: makeOffer(), deviceId: 'controlled', sessionId: 'task', movable: true };
  link.getPresenceAvailability.mockImplementation(() => null);
  link.readDeviceList.mockResolvedValue({ devices: [device('controlled'), device('studio')] });
  serve({ providers: [provider()] });
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  revokedDevicesStore.clearAll();
  resetAgentCapabilitiesCache();
  vi.clearAllMocks();
  readCapabilities.mockReset().mockResolvedValue({});
});

it('switches and continues once from the suggestion while the model picker is closed', async () => {
  await render();
  expect(view.regular).toEqual([]);
  expect(view.switchOfferRemoteCatalogs).toMatchObject([{ deviceId: 'studio', status: 'ready' }]);
  await click();
  expect(readCapabilities).toHaveBeenCalledExactlyOnceWith('codex');
  expect(hostCapabilities).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledExactlyOnceWith({ targetAgentKind: 'codex', model: 'backup-model', providerId: 'backup',
    effort: 'high', fastMode: false, agentDeviceId: 'studio' }, { preserveModelGroupBinding: true });
  expect(bind).toHaveBeenCalledExactlyOnceWith({ sessionId: 'task', selection: { type: 'route', id: 'route-1' },
    route: { agentKind: 'codex', providerId: 'backup', model: 'backup-model', agentDeviceId: 'studio' } });
  expect(continueTail).toHaveBeenCalledOnce();
});

it('retries once when the target computer drops the capability read for a suggestion', async () => {
  readCapabilities.mockRejectedValueOnce(new Error('NOT_CONNECTED')).mockResolvedValueOnce({});
  await render();
  await click();
  expect(readCapabilities).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledOnce();
  expect(bind).toHaveBeenCalledOnce();
  expect(continueTail).toHaveBeenCalledOnce();
});

it('sends one continuation when the suggestion is pressed twice', async () => {
  const finish = deferCapabilities();
  await render();
  await act(async () => {
    const first = view.applyModelGroupSwitchOffer(state.offer!, 'tail');
    const second = view.applyModelGroupSwitchOffer(state.offer!, 'tail');
    finish();
    await Promise.all([first, second]);
  });
  expect(write).toHaveBeenCalledOnce();
  expect(continueTail).toHaveBeenCalledOnce();
});

it('does nothing before the catalog arrives, does not replay that press, and works on the next press', async () => {
  let deliver!: (value: unknown) => void;
  link.invoke.mockImplementation((deviceId: string, channel: string) => channel === 'maker:provider:list' && deviceId === 'studio'
    ? new Promise((done) => { deliver = done; }) : Promise.resolve({ shares: [] }));
  await render();
  expect(view.switchOfferRemoteCatalogs[0]?.status).toBe('loading');
  await click();
  expectNothingSent();
  await act(async () => { deliver({ providers: [provider()] }); });
  await render();
  expectNothingSent();
  await click();
  expect(write).toHaveBeenCalledOnce();
  expect(continueTail).toHaveBeenCalledOnce();
});

it.each([
  ['account', () => { auth.accountGeneration = 2; }],
  ['controlled computer', () => { state.deviceId = 'other-host'; }],
  ['task', () => { state.sessionId = 'other-task'; }],
  ['withdrawn suggestion', () => { state.offer = null; }],
  ['replaced suggestion', () => { state.offer = makeOffer({ model: 'another-model' }); }],
  ['revoked computer', () => { revokedDevicesStore.markRevoked('studio'); }],
  ['offline computer', () => { link.getPresenceAvailability.mockImplementation(() => false); link.presenceVersion += 1; }],
] as const)('drops a pending press after a change of %s', async (_name, change) => {
  const finish = deferCapabilities();
  await render();
  const offer = state.offer!;
  let pending!: Promise<void>;
  await act(async () => { pending = view.applyModelGroupSwitchOffer(offer, 'tail'); });
  expect(readCapabilities).toHaveBeenCalledOnce();
  await act(async () => { change(); });
  await render();
  await act(async () => { finish(); await pending; });
  expectNothingSent();
});

it('drops a pending press when the task page closes before the capability read finishes', async () => {
  const finish = deferCapabilities();
  await render();
  let pending!: Promise<void>;
  await act(async () => { pending = view.applyModelGroupSwitchOffer(state.offer!, 'tail'); });
  expect(readCapabilities).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  await act(async () => { finish(); await pending; });
  expectNothingSent();
});

it('does not continue a press after the task page closes while the model group is being bound', async () => {
  let finishBind!: () => void;
  bind.mockImplementationOnce(() => new Promise<undefined>((done) => { finishBind = () => done(undefined); }));
  await render();
  let pending!: Promise<void>;
  await act(async () => { pending = view.applyModelGroupSwitchOffer(state.offer!, 'tail'); });
  expect(bind).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  await act(async () => { finishBind(); await pending; });
  expect(continueTail).not.toHaveBeenCalled();
});

it('keeps a pending press when the same suggestion is read again', async () => {
  const finish = deferCapabilities();
  await render();
  const offer = state.offer!;
  let pending!: Promise<void>;
  await act(async () => { pending = view.applyModelGroupSwitchOffer(offer, 'tail'); });
  state.offer = makeOffer();
  await render();
  await act(async () => { finish(); await pending; });
  expect(write).toHaveBeenCalledOnce();
  expect(continueTail).toHaveBeenCalledOnce();
});

it('drops a pending press when the suggestion is replaced even if the target computer was loaded before', async () => {
  lastKnown.current.byCatalogKey.set('studio', [provider()]);
  const finish = deferCapabilities();
  await render();
  const offer = state.offer!;
  let pending!: Promise<void>;
  await act(async () => { pending = view.applyModelGroupSwitchOffer(offer, 'tail'); });
  expect(readCapabilities).toHaveBeenCalledOnce();
  state.offer = makeOffer({ model: 'another-model' });
  await render();
  await act(async () => { finish(); await pending; });
  expectNothingSent();
});

it('sends nothing when reading the target computer fails and accepts the next press', async () => {
  readCapabilities.mockRejectedValueOnce(new Error('unreachable'));
  await render();
  await act(async () => { await expect(view.applyModelGroupSwitchOffer(state.offer!, 'tail')).rejects.toThrow('unreachable'); });
  expectNothingSent();
  await click();
  expect(write).toHaveBeenCalledOnce();
  expect(continueTail).toHaveBeenCalledOnce();
});

it('does not continue after the account changes during the switch', async () => {
  let finish!: (value: boolean) => void;
  write.mockImplementationOnce(() => new Promise((done) => { finish = done; }));
  await render();
  let pending!: Promise<void>;
  await act(async () => { pending = view.applyModelGroupSwitchOffer(state.offer!, 'tail'); });
  expect(write).toHaveBeenCalledOnce();
  auth.accountGeneration = 2;
  await render();
  await act(async () => { finish(true); await pending; });
  expect(bind).not.toHaveBeenCalled();
  expect(continueTail).not.toHaveBeenCalled();
});

it.each([
  ['requires payment', { providers: [provider({}, { availability: 'requires_payment' })] }],
  ['is not shared for remote use', { providers: [provider({ remoteInvocationEnabled: false })] }],
  ['is outside the remote model list', { providers: [provider({ remoteModelIds: ['something-else'] })] }],
  ['is hidden on that computer', { providers: [provider()], modelVisibilityOverrides: { 'codex:backup:backup-model': false } }],
  ['has a disconnected source', { providers: [provider({ connected: false })] }],
  ['is missing', { providers: [provider({ models: { codex: [] } })] }],
])('does not switch to a model that %s', async (_name, payload) => {
  serve(payload);
  await render();
  await click();
  expectNothingSent();
});

it('does not switch to a hidden model when the target computer catalog was loaded before', async () => {
  lastKnown.current.byCatalogKey.set('studio', [provider()]);
  serve({ providers: [provider()], modelVisibilityOverrides: { 'codex:backup:backup-model': false } });
  await render();
  await click();
  expectNothingSent();
});

it('keeps the existing location and suggestion checks', async () => {
  state.movable = false;
  await render();
  await click();
  expectNothingSent();
  state.movable = true;
  await render();
  await click(makeOffer({ agentDeviceId: 'unrelated' }));
  expectNothingSent();
});

it('locks the banner while a pressed suggestion waits, so Retry cannot add a second continuation', async () => {
  const finish = deferCapabilities();
  await render();
  expect(bannerButton('modelGroupSwitch').disabled).toBe(false);
  expect(bannerButton('continue').disabled).toBe(false);

  await act(async () => { bannerButton('modelGroupSwitch').click(); });
  expect(readCapabilities).toHaveBeenCalledOnce();
  expect(bannerButton('modelGroupSwitch').disabled).toBe(true);
  expect(bannerButton('continue').disabled).toBe(true);
  await act(async () => { bannerButton('continue').click(); });
  expect(continueTail).not.toHaveBeenCalled();

  await act(async () => { finish(); });
  await render();
  expect(write).toHaveBeenCalledOnce();
  expect(bind).toHaveBeenCalledOnce();
  expect(continueTail).toHaveBeenCalledOnce();
  expect(bannerButton('modelGroupSwitch').disabled).toBe(false);
  expect(bannerButton('continue').disabled).toBe(false);
});

it('unlocks the banner when the suggestion cannot be applied', async () => {
  readCapabilities.mockRejectedValueOnce(new Error('unreachable'));
  await render();
  await act(async () => { await expect(view.applyModelGroupSwitchOffer(state.offer!, 'tail')).rejects.toThrow('unreachable'); });
  await render();
  expectNothingSent();
  expect(bannerButton('modelGroupSwitch').disabled).toBe(false);
  expect(bannerButton('continue').disabled).toBe(false);
});

it('does not start a suggestion while the banner is already sending a continuation', async () => {
  await render();
  await act(async () => { view.setTailBannerBusy(true); });
  expect(bannerButton('modelGroupSwitch').disabled).toBe(true);
  await click();
  expect(readCapabilities).not.toHaveBeenCalled();
  expectNothingSent();
  await act(async () => { view.setTailBannerBusy(false); });
  await click();
  expect(write).toHaveBeenCalledOnce();
  expect(continueTail).toHaveBeenCalledOnce();
});

it('leaves the banner alone for a suggestion pressed in the queue error row', async () => {
  const finish = deferCapabilities();
  await render();
  let pending!: Promise<void>;
  await act(async () => { pending = view.applyModelGroupSwitchOffer(state.offer!, 'queue'); });
  expect(readCapabilities).toHaveBeenCalledOnce();
  expect(bannerButton('continue').disabled).toBe(false);
  await act(async () => { finish(); await pending; });
  expect(write).toHaveBeenCalledOnce();
});
