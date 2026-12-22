// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import type { BrowserWindow, WebContents, WebFrameMain } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { exposePluginPageModelPicker } from '../../../preload/ghostPageModelPickerBridge';
import type { InstalledGhost } from '../../../shared/ghost.js';
import {
  NATIVE_PLUGIN_MODEL_PICKER_CONTROL,
  type PluginDecisionModelPickerChoice,
  type PluginDecisionModelPickerItem,
  type PluginModelPickerPresentation,
  type PluginModelPickerRoute,
  type PluginPageDecisionModelPickerOptions,
  type PluginPageModelPickerOptions,
} from '../../../shared/pluginModelPicker.js';
import { GhostModelPicker } from '../ghostModelPicker.js';
import { installGhostPageModelPicker } from '../ghostPageModelPicker.js';
import { GhostPanelGuestRegistry } from '../ghostPanelSlotCore.js';
import { createPluginWebContentsView } from '../pluginWebContentsViewFactory.desktop.js';
import { createPluginWindowReplies, resolvePluginWindowReply } from '../pluginWindowRepliesCore.js';

const mocked = vi.hoisted(() => ({
  local: vi.fn(), construct: vi.fn(), attachPicker: vi.fn(), expose: vi.fn(), invoke: vi.fn(), send: vi.fn(),
  on: vi.fn(), removeListener: vi.fn(), registry: vi.fn(),
}));
vi.mock('electron', async importOriginal => ({
  ...await importOriginal<typeof import('electron')>(),
  WebContentsView: class { constructor(options: unknown) { return mocked.construct(options); } },
  contextBridge: { exposeInMainWorld: mocked.expose },
  ipcRenderer: { invoke: mocked.invoke, send: mocked.send, on: mocked.on, removeListener: mocked.removeListener },
}));
vi.mock('../../appSessionState.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(),
  activeOwnerScopeKey: () => 'cloud:owner:1',
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'owner', generation: 1 }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../lifecycle.js', () => ({ trackIsolatedRenderer: vi.fn() }));
vi.mock('../remotePluginSettingsController.js', () => ({ resolveRemoteSettingsAttach: vi.fn(() => null) }));
vi.mock('../index.js', () => ({
  attachGhostPageModelPicker: mocked.attachPicker,
  attachGhostPanelGuestWebContents: () => true,
  getGhostPanelGuestRegistry: mocked.registry,
  resolveGhostWebviewAttach: mocked.local,
}));

type PickerApi = {
  pickModel(options: PluginPageModelPickerOptions): Promise<unknown>;
  pickDecisionModel(options: PluginPageDecisionModelPickerOptions): Promise<unknown>;
};
const rect = { x: 10, y: 12, width: 40, height: 20 };
const route: PluginModelPickerRoute = {
  agentKind: 'codex', providerId: 'mine', model: 'model', effort: 'high', fastMode: false,
};
const model: PluginDecisionModelPickerItem = {
  model: 'model', providerId: 'mine', name: 'Model', modelName: 'Model', groupName: 'Mine',
  source: 'own', subscription: false, agentKind: 'codex',
};
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function fixture({ focused = true, occlusionEvent = true, deferArmed = false, emitVisibility = true } = {}) {
  const ghost = {
    enabled: true, instanceKey: 'notes', dir: '/plugins/notes',
    manifest: { name: 'Notes', id: 'notes', version: '1.0.0', mainView: { html: 'main.html', multiple: true }, cindy: { models: ['decisions'] } },
    approval: { state: 'approved' }, approvedCindyModelActions: ['decisions'],
  } as unknown as InstalledGhost;
  const picker = new GhostModelPicker({
    getGhost: () => ghost, installation: () => 'owner:1', target: () => null,
    available: async () => true, listLocalDecisionModels: () => [model],
  });
  const registry = new GhostPanelGuestRegistry();
  const bus = new EventEmitter();
  const pageState = { visible: false, foreground: true, minimized: false, destroyed: false, forcedHidden: false, failNextShow: false };
  const log: string[] = [];
  const guestIpc = Object.assign(new EventEmitter(), { handle: vi.fn() });
  const guestFrame = { detached: false, send: (channel: string, receipt: unknown) => {
    queueMicrotask(() => bus.emit(channel, {}, receipt));
  } };
  const guest = Object.assign(new EventEmitter(), {
    id: 42, ipc: guestIpc, mainFrame: guestFrame,
    isDestroyed: () => pageState.destroyed, getZoomFactor: () => 1.5,
    isFocused: () => focused, focus: vi.fn(() => { log.push('focus'); }),
    setWindowOpenHandler: vi.fn(), loadURL: vi.fn(async () => {}),
    close: () => { pageState.destroyed = true; guest.emit('destroyed'); },
  });
  const host = Object.assign(new EventEmitter(), {
    id: 8, mainFrame: { detached: false }, isDestroyed: () => false, getZoomFactor: () => 1.25,
  });
  const browser = Object.assign(new EventEmitter(), {
    webContents: host, isFocused: () => pageState.foreground, isDestroyed: () => false,
    isVisible: () => !pageState.minimized, isMinimized: () => pageState.minimized,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  });
  const setVisible = vi.fn((visible: boolean) => {
    if (visible && pageState.failNextShow) {
      pageState.failNextShow = false;
      throw Error('Failed to show the fixture view');
    }
    if (pageState.visible === visible) return;
    pageState.visible = visible;
    log.push(visible ? 'show' : 'hide');
    if (emitVisibility && (visible || occlusionEvent)) queueMicrotask(() => document.dispatchEvent(new Event('visibilitychange')));
  });
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => !pageState.visible || pageState.minimized || pageState.forcedHidden);
  mocked.construct.mockReturnValue({ webContents: guest, getBounds: () => ({ x: 100, y: 50, width: 500, height: 300 }), setVisible });
  mocked.local.mockReturnValue({ ghost, partition: 'cindy-ghost-owner:cloud:fixture:notes', owner: { mode: 'cloud', dataOwnerId: 'owner' } });
  mocked.registry.mockReturnValue(registry);
  const replies = createPluginWindowReplies();
  const push = vi.fn<(channel: string, payload: PluginModelPickerPresentation | { requestId: string }) => void>();
  mocked.attachPicker.mockImplementation((wc, contents, instanceId, isCurrent, native) => installGhostPageModelPicker({
    host: wc, guest: contents, instanceId, isCurrent, native, picker: () => picker, push,
    issueReply: (id, current) => replies.issue(host.mainFrame, 'picker', id, current, 90_000),
  }));
  let delivery: Promise<void> | undefined;
  mocked.invoke.mockImplementation((channel, payload) => {
    const gate = delivery;
    delivery = undefined;
    const [, handler] = guestIpc.handle.mock.calls.find(([key]) => key === channel)!;
    return (handler({ sender: guest, senderFrame: guestFrame }, payload) as Promise<unknown>).then(async result => {
      await gate;
      return result;
    });
  });
  const emit = (channel: string, args: unknown[], senderFrame = guestFrame) => {
    guestIpc.emit(channel, { sender: guest, senderFrame }, ...args);
  };
  const heldArms: Array<() => void> = [];
  mocked.send.mockImplementation((channel, ...args) => {
    if (deferArmed && args[1] === 'armed') heldArms.push(() => emit(channel, args));
    else queueMicrotask(() => emit(channel, args));
  });
  mocked.on.mockImplementation((channel, listener) => bus.on(channel, listener));
  mocked.removeListener.mockImplementation((channel, listener) => bus.removeListener(channel, listener));
  const surface = await createPluginWebContentsView({
    surfaceKind: 'mainView', instanceId: 'notes', src: 'cindy-ghost://notes/main.html',
    host: host as unknown as WebContents, frame: host.mainFrame as WebFrameMain,
    window: browser as unknown as BrowserWindow, signal: new AbortController().signal, isContextCurrent: () => true,
  });
  cleanup.push(surface.close);
  surface.setVisible(true);
  await Promise.resolve();
  const prefs = mocked.construct.mock.calls[0][0].webPreferences;
  vi.stubGlobal('process', Object.assign(Object.create(process), { isMainFrame: true, argv: prefs.additionalArguments }));
  exposePluginPageModelPicker();
  const api = mocked.expose.mock.calls[0][1] as PickerApi;
  const pick = (decision: boolean) => decision
    ? api.pickDecisionModel({ anchor: rect, allowRemote: false }) : api.pickModel({ anchor: rect });
  const present = async (decision: boolean) => {
    const selected = pick(decision);
    await Promise.resolve();
    await Promise.resolve();
    const presentation = push.mock.calls.filter(([channel]) => channel === 'ghosts:model-picker:request').at(-1)?.[1];
    if (!presentation || !('ghostId' in presentation)) throw Error('Expected selection request');
    return { selected, presentation };
  };
  const reply = (requestId: string, selection: { route?: PluginModelPickerRoute; decisionChoice?: PluginDecisionModelPickerChoice } | null, document: object = host.mainFrame) => resolvePluginWindowReply('ghosts:model-picker:resolve', {
    requestId, route: null, ...(selection ?? {}),
  }, { document, replies, picker: (id, next, options) => picker.resolve(host.id, id, next, options), form: () => false, forge: () => false });
  return { browser, guest, host, api, surface, pageState, log, push, present, pick, emit, reply, setVisible,
    deliverArmed: () => { for (const arm of heldArms.splice(0)) arm(); },
    deferReply: (gate: Promise<void>) => { delivery = gate; },
  };
}

it.each([false, true])('keeps only the selection that hid the native page (decisions: %s)', async decision => {
  const f = await fixture();
  const { presentation, selected } = await f.present(decision);
  expect(document.hidden).toBe(true);
  expect(f.log).toEqual(['show', 'hide']);
  expect(presentation.pageAnchor).toEqual({
    guestId: 42, rect, zoomFactor: 1.2,
    nativeSlot: { generation: expect.any(Number), bounds: { x: 80, y: 40, width: 400, height: 240 } },
  });
  const answer: Parameters<typeof f.reply>[1] = decision
    ? { decisionChoice: { kind: 'model', model: model.model, providerId: model.providerId } }
    : { route };
  expect(await f.reply(presentation.requestId, answer, {})).toEqual({ handled: false, accepted: false });
  expect(await f.reply(presentation.requestId, answer)).toEqual({ handled: true, accepted: true });
  expect(await selected).toMatchObject({ ok: true, ...(decision ? { selection: { model: 'model' } } : { route }) });
  expect(f.log).toEqual(['show', 'hide', 'show', 'focus']);
  expect(await f.reply(presentation.requestId, answer)).toEqual({ handled: false, accepted: false });
});

it.each([false, true].flatMap(decision =>
  (['minimize', 'blur', 'tab', 'navigate', 'same-document navigation', 'destroy', 'scroll', 'resize', 'click', 'escape', 'visibility'] as const)
    .map(reason => [decision, reason] as const),
))(
  'still cancels native selection (decisions: %s) on %s', async (decision, reason) => {
    const f = await fixture();
    const { presentation, selected } = await f.present(decision);
    const interrupt = {
      minimize: () => { f.pageState.minimized = true; f.browser.emit('minimize'); },
      blur: () => f.browser.emit('blur'),
      tab: () => f.surface.setVisible(false),
      navigate: () => f.guest.emit('did-start-navigation', {}, 'cindy-ghost://notes/main.html', false, true),
      'same-document navigation': () => f.guest.emit('did-start-navigation', {}, 'cindy-ghost://notes/main.html#other', true, true),
      destroy: f.guest.close,
      scroll: () => window.dispatchEvent(new Event('scroll')),
      resize: () => window.dispatchEvent(new Event('resize')),
      click: () => document.dispatchEvent(new Event('pointerdown')),
      escape: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })),
      visibility: () => document.dispatchEvent(new Event('visibilitychange')),
    };
    interrupt[reason]();
    expect(await selected).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    if (['minimize', 'blur', 'navigate', 'same-document navigation'].includes(reason)) expect(f.guest.focus).not.toHaveBeenCalled();
    expect(f.push.mock.calls.filter(([channel]) => channel === 'ghosts:model-picker:dismissed')).toEqual([
      ['ghosts:model-picker:dismissed', { requestId: presentation.requestId }],
    ]);
    expect(await f.reply(presentation.requestId, { route })).toEqual({ handled: false, accepted: false });
  },
);

it('drops old call messages and cleanup after the next request has opened', async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<void>();
  f.deferReply(gate.promise);
  const first = await f.present(false);
  const firstHidden = mocked.send.mock.calls.find(([, , action]) => action === 'hidden')!;
  try {
    expect(await f.reply(first.presentation.requestId, null)).toEqual({ handled: true, accepted: true });
    const next = await f.present(true);
    f.emit(NATIVE_PLUGIN_MODEL_PICKER_CONTROL, firstHidden.slice(1));
    f.emit(NATIVE_PLUGIN_MODEL_PICKER_CONTROL, [mocked.invoke.mock.calls[1][1].callId, 'cancel'], { ...f.guest.mainFrame });
    gate.resolve();
    expect(await first.selected).toMatchObject({ errorCode: 'CANCELLED' });
    expect(document.hidden).toBe(true);
    expect(f.guest.focus).toHaveBeenCalledOnce();
    expect(await f.reply(next.presentation.requestId, null)).toEqual({ handled: true, accepted: true });
    expect(await next.selected).toMatchObject({ errorCode: 'CANCELLED' });
    expect(f.guest.focus).toHaveBeenCalledTimes(2);
  } finally {
    gate.resolve();
  }
});

it.each([false, true])('restores visibility without stealing focus (was focused: %s)', async focused => {
  const f = await fixture({ focused });
  const { presentation, selected } = await f.present(false);
  f.pageState.foreground = !focused;
  expect(await f.reply(presentation.requestId, { route })).toEqual({ handled: true, accepted: true });
  expect(await selected).toMatchObject({ ok: true });
  expect(f.log).toEqual(['show', 'hide', 'show']);
  expect(f.guest.focus).not.toHaveBeenCalled();
});

it('does not consume a hidden notification with an obsolete surface generation', async () => {
  const f = await fixture({ occlusionEvent: false });
  const { presentation, selected } = await f.present(false);
  const [, callId, , receipt] = mocked.send.mock.calls.find(([, , action]) => action === 'armed')!;
  f.emit(NATIVE_PLUGIN_MODEL_PICKER_CONTROL, [callId, 'hidden', { ...receipt, generation: receipt.generation - 1 }]);
  expect(await selected).toMatchObject({ errorCode: 'CANCELLED' });
  expect(await f.reply(presentation.requestId, { route })).toEqual({ handled: false, accepted: false });
});


it.each([false, true].flatMap(decision => [false, true].map(lateEvent => [decision, lateEvent] as const)))(
  'cancels a pre-arm tab switch even after switching back (decisions: %s, late event: %s)', async (decision, lateEvent) => {
    const f = await fixture({ deferArmed: true, emitVisibility: false });
    const result = f.pick(decision);
    await Promise.resolve();
    expect(mocked.send.mock.calls.some(([, , action]) => action === 'armed')).toBe(true);
    f.surface.setVisible(false);
    f.surface.setVisible(true);
    f.deliverArmed();
    if (lateEvent) {
      f.pageState.forcedHidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
    }
    await Promise.resolve();
    expect(f.push.mock.calls.filter(([channel]) => channel === 'ghosts:model-picker:request')).toEqual([]);
    expect(await result).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(f.pageState.visible).toBe(true);
  },
);

it.each([false, true])('rejects a selection requested by an already hidden document (decisions: %s)', async decision => {
  const f = await fixture({ emitVisibility: false });
  f.pageState.forcedHidden = true;
  const result = f.pick(decision);
  f.pageState.forcedHidden = false;
  expect(mocked.invoke).not.toHaveBeenCalled();
  expect(await result).toMatchObject({ ok: false });
  expect(f.push).not.toHaveBeenCalled();
});

it('retries a failed visibility restore without returning focus to the hidden guest', async () => {
  const f = await fixture();
  const { presentation, selected } = await f.present(false);
  f.pageState.failNextShow = true;
  expect(await f.reply(presentation.requestId, { route })).toEqual({ handled: true, accepted: true });
  expect(await selected).toMatchObject({ ok: true });
  expect(f.pageState.visible).toBe(false);
  expect(f.guest.focus).not.toHaveBeenCalled();
  f.setVisible.mockClear();
  f.surface.setVisible(true);
  expect(f.setVisible).toHaveBeenCalledExactlyOnceWith(true);
  expect(f.pageState.visible).toBe(true);
  expect(f.guest.focus).not.toHaveBeenCalled();
});
