import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { REMOTE_INVOKE_ALLOWLIST } from '@cindy/device-link';
import {
  DEVICE_LINK_INVOKE,
  DEVICE_LINK_PUSH,
  type RemoteControlConsentPrompt,
} from '../../../shared/deviceLinkIpc.js';
import { RemoteControlConsent, consentDeviceName } from '../remoteControlConsent.js';
import {
  cancelRemoteControlConsentPrompts,
  promptRemoteControlConsent,
  registerRemoteControlConsentIpc,
} from '../remoteControlConsentPrompt.js';
import { clearControllerPlatforms, getControllerApp, setControllerPlatform } from '../controllerPlatform.js';
import { createExternalSettingsPoller } from '../externalSettingsSync.js';
import {
  createDeviceLinkSettingsStore,
  effectiveControllerRevocationVersion,
} from '../settings-store.js';
import { createRemoteControlConsentSubscriptions } from '../../../preload/remoteControlConsentSubscriptions.js';

const promptMocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  owner: 'owner-a',
  boundaryPending: false,
  trustedWindow: true,
  trustedEvent: true,
  invalidatedListeners: new Set<() => void>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      promptMocks.handlers.set(channel, handler);
    },
  },
}));

vi.mock('../../i18n.desktop.js', () => ({
  t: (key: string) =>
    key === 'remoteControlConsent.detail' ? '{{device}}::{{purpose}}' : key,
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => promptMocks.owner,
  isAppSessionBoundaryPending: () => promptMocks.boundaryPending,
  onAppSessionInvalidated: (listener: () => void) => {
    promptMocks.invalidatedListeners.add(listener);
    return () => {
      promptMocks.invalidatedListeners.delete(listener);
    };
  },
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  isTrustedAppRendererWindow: (win: { isDestroyed?: () => boolean } | null | undefined) =>
    Boolean(win && !win.isDestroyed?.() && promptMocks.trustedWindow),
  assertTrustedAppRendererEvent: (event: {
    sender?: { id?: number; mainFrame?: unknown };
    senderFrame?: { parent?: unknown };
  }) => {
    if (
      !promptMocks.trustedEvent ||
      !event?.sender ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.parent !== null
    ) {
      throw new Error('PERMISSION_DENIED');
    }
  },
}));

function makeWindow(options: { id?: number; minimized?: boolean; loading?: boolean } = {}) {
  const send = vi.fn();
  const mainFrame = { url: 'http://localhost:5173', parent: null as unknown };
  const contents = Object.assign(new EventEmitter(), {
    id: options.id ?? 10,
    send,
    isDestroyed: () => false,
    isLoadingMainFrame: () => options.loading ?? false,
    mainFrame,
  });
  let destroyed = false;
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => destroyed,
    isMinimized: () => options.minimized ?? false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    markDestroyed: () => {
      destroyed = true;
    },
  });
  return {
    win: win as unknown as BrowserWindow & EventEmitter & {
      restore: ReturnType<typeof vi.fn>;
      show: ReturnType<typeof vi.fn>;
      focus: ReturnType<typeof vi.fn>;
      markDestroyed: () => void;
    },
    contents,
    send,
  };
}

function answerPrompt(
  contents: { id: number; mainFrame: unknown },
  requestId: unknown,
  confirmed: unknown,
  overrideEvent?: unknown,
) {
  const handler = promptMocks.handlers.get(DEVICE_LINK_INVOKE.REMOTE_CONTROL_CONSENT_ANSWER);
  if (!handler) throw new Error('Consent answer IPC handler is not registered');
  return handler(
    overrideEvent ?? { sender: contents, senderFrame: contents.mainFrame },
    requestId,
    confirmed,
  );
}

const id = '12345678-1234-1234-1234-123456789abc';
function harness(app?: string | (() => string | undefined)) {
  let enabled = false, eligible = true, scope = 'owner-a';
  const send = vi.fn();
  const prompt = vi.fn<(peer: string, purpose: string, signal: AbortSignal) => Promise<boolean>>().mockResolvedValue(true);
  const enable = vi.fn(async (assertCurrent: () => void) => { assertCurrent(); enabled = true; });
  const consent = new RemoteControlConsent({ scope: () => scope, app: typeof app === 'function' ? app : () => app,
    eligible: () => eligible, enabled: () => enabled, send, prompt, enable });
  return { consent, send, prompt, enable, revoke: () => { eligible = false; }, switchAccount: () => { scope = 'owner-b'; } };
}
const request = () => ({ version: 1, kind: 'request', id, purpose: 'Download source', ttlMs: 45_000 });

beforeEach(() => {
  promptMocks.handlers.clear();
  promptMocks.owner = 'owner-a';
  promptMocks.boundaryPending = false;
  promptMocks.trustedWindow = true;
  promptMocks.trustedEvent = true;
  promptMocks.invalidatedListeners.clear();
  registerRemoteControlConsentIpc();
});

afterEach(() => {
  cancelRemoteControlConsentPrompts();
  vi.useRealTimers();
});

describe('remote control consent', () => {
  it('retains a known App across old presence until explicitly replaced or the owner cache resets', async () => {
    clearControllerPlatforms();
    setControllerPlatform('other', 'darwin', 'cindy-friend');
    const h = harness(() => getControllerApp('other'));
    try {
      setControllerPlatform('other', 'darwin');
      const result = h.consent.request('other', 'Download source');
      expect(h.send).not.toHaveBeenCalled();
      await expect(result).resolves.toBe('unavailable');
      setControllerPlatform('other', 'darwin', 'cindy');
      expect(getControllerApp('other')).toBe('cindy');
      clearControllerPlatforms();
      setControllerPlatform('other', 'darwin');
      expect(getControllerApp('other')).toBeUndefined();
    } finally { h.consent.reset(); clearControllerPlatforms(); }
  });
  it.each(['cindy-friend', 'other-app'])('does not exchange Cindy consent requests with app=%s', async app => {
    const h = harness(app);
    await expect(h.consent.request('other', 'Download source')).resolves.toBe('unavailable');
    await h.consent.receive('other', request());
    expect(h.send).not.toHaveBeenCalled();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.enable).not.toHaveBeenCalled();
  });
  it('routes consent through WindowConfirmationBridge to the trusted main window and keeps answer IPC local-only', async () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(DEVICE_LINK_INVOKE.REMOTE_CONTROL_CONSENT_ANSWER)).toBe(false);
    expect(REMOTE_INVOKE_ALLOWLIST.has(DEVICE_LINK_INVOKE.REQUEST_REMOTE_CONTROL_CONSENT)).toBe(false);
    const { win, contents, send } = makeWindow({ minimized: true });
    const abort = new AbortController();
    const pending = promptRemoteControlConsent(win, 'A-AAA-202603-22', 'Verify\nPR #16694', abort.signal);
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(
      DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_REQUEST,
      expect.objectContaining({
        title: 'remoteControlConsent.title',
        detail: 'A-AAA-202603-22::Verify PR #16694',
        confirmText: 'remoteControlConsent.enable',
        cancelText: 'remoteControlConsent.decline',
      }),
    );
    const payload = send.mock.calls[0]![1] as RemoteControlConsentPrompt;
    expect(answerPrompt(contents, payload.requestId, true)).toBe(true);
    expect(await pending).toBe(true);
    expect(send).toHaveBeenCalledWith(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_DISMISSED, payload.requestId);
    expect(answerPrompt(contents, payload.requestId, true)).toBe(false);
  });
  it('fails closed when the main window is unavailable, loading, untrusted, or switching accounts', async () => {
    const abort = new AbortController();
    await expect(promptRemoteControlConsent(null, 'Computer', 'Download', abort.signal)).rejects.toThrow('unavailable');
    const loading = makeWindow({ loading: true });
    await expect(promptRemoteControlConsent(loading.win, 'Computer', 'Download', abort.signal)).rejects.toThrow('unavailable');
    expect(loading.send).not.toHaveBeenCalled();
    const untrusted = makeWindow();
    promptMocks.trustedWindow = false;
    await expect(promptRemoteControlConsent(untrusted.win, 'Computer', 'Download', abort.signal)).rejects.toThrow('unavailable');
    expect(untrusted.send).not.toHaveBeenCalled();
    promptMocks.trustedWindow = true;
    promptMocks.boundaryPending = true;
    await expect(promptRemoteControlConsent(untrusted.win, 'Computer', 'Download', abort.signal)).rejects.toThrow('unavailable');
    expect(untrusted.send).not.toHaveBeenCalled();
  });
  it.each(['approve', 'expire', 'abort', 'owner', 'navigation'] as const)(
    'preserves the original main-owned decision and lifetime across delayed preload subscription: %s',
    async outcome => {
      vi.useFakeTimers();
      const ipc = new EventEmitter();
      const subscriptions = createRemoteControlConsentSubscriptions(ipc);
      const { win, contents, send } = makeWindow();
      send.mockImplementation((channel, payload) => { ipc.emit(channel, {}, payload); });
      const abort = new AbortController();
      const pending = promptRemoteControlConsent(win, 'Computer', 'Download', abort.signal);
      const payload = send.mock.calls[0]![1] as RemoteControlConsentPrompt;
      if (outcome === 'expire') await vi.runAllTimersAsync();
      if (outcome === 'abort') abort.abort();
      if (outcome === 'owner') {
        promptMocks.owner = 'owner-b';
        for (const listener of [...promptMocks.invalidatedListeners]) listener();
      }
      if (outcome === 'navigation') {
        contents.emit('did-start-navigation', {}, 'http://localhost:5173/', false, true);
      }
      const receive = vi.fn();
      subscriptions.onRequest(receive);
      if (outcome === 'approve') {
        expect(receive).toHaveBeenCalledExactlyOnceWith(payload);
        expect(answerPrompt(contents, payload.requestId, true)).toBe(true);
        expect(await pending).toBe(true);
      } else {
        expect(receive).not.toHaveBeenCalled();
        expect(answerPrompt(contents, payload.requestId, true)).toBe(false);
        expect(await pending).toBe(false);
      }
    },
  );
  it.each([
    'abort',
    'close',
    'destroyed',
    'render-process-gone',
    'navigation',
    'session-invalidated',
    'cancel-all',
  ] as const)('retires a pending Cindy consent dialog on %s and rejects late approval', async reason => {
    const { win, contents, send } = makeWindow({ id: 21 });
    const abort = new AbortController();
    const pending = promptRemoteControlConsent(win, 'Computer', 'Download', abort.signal);
    const payload = send.mock.calls[0]![1] as RemoteControlConsentPrompt;
    if (reason === 'abort') abort.abort();
    else if (reason === 'close') win.emit('close');
    else if (reason === 'navigation') {
      contents.emit('did-start-navigation', {}, 'http://localhost:5173/', false, true);
    } else if (reason === 'session-invalidated') {
      for (const listener of [...promptMocks.invalidatedListeners]) listener();
    } else if (reason === 'cancel-all') {
      cancelRemoteControlConsentPrompts();
    } else {
      contents.emit(reason);
    }
    expect(await pending).toBe(false);
    expect(send).toHaveBeenCalledWith(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_DISMISSED, payload.requestId);
    expect(answerPrompt(contents, payload.requestId, true)).toBe(false);
  });
  it.each([true, false, 'expire'] as const)(
    'keeps same-document consent pending until the original request receives %s',
    async decision => {
      vi.useFakeTimers();
      const { win, contents, send } = makeWindow();
      const h = harness();
      h.prompt.mockImplementation((_peer, purpose, signal) =>
        promptRemoteControlConsent(win, 'Computer', purpose, signal),
      );
      const settled = vi.fn();
      const pending = h.consent.receive('other', request()).then(settled);
      const payload = send.mock.calls[0]![1] as RemoteControlConsentPrompt;
      await vi.advanceTimersByTimeAsync(8_000);
      contents.emit('did-start-navigation', {}, 'http://localhost:5173/#/other', true, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledExactlyOnceWith(
        DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_REQUEST,
        payload,
      );
      expect(h.send).not.toHaveBeenCalled();
      expect(h.enable).not.toHaveBeenCalled();
      if (decision === 'expire') {
        await vi.advanceTimersByTimeAsync(36_999);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      } else {
        expect(answerPrompt(contents, payload.requestId, decision)).toBe(true);
      }
      await pending;
      expect(h.enable).toHaveBeenCalledTimes(decision === true ? 1 : 0);
      expect(h.send).toHaveBeenCalledExactlyOnceWith(
        'other',
        expect.objectContaining({
          id,
          result: decision === 'expire' ? 'expired' : decision ? 'enabled' : 'declined',
        }),
      );
      expect(send).toHaveBeenLastCalledWith(
        DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_DISMISSED,
        payload.requestId,
      );
      expect(answerPrompt(contents, payload.requestId, true)).toBe(false);
    },
  );
  it('preserves consent across subframe navigation but cancels a later main-frame document navigation', async () => {
    const { win, contents, send } = makeWindow();
    const pending = promptRemoteControlConsent(win, 'Computer', 'Download', new AbortController().signal);
    const settled = vi.fn();
    void pending.then(settled);
    const payload = send.mock.calls[0]![1] as RemoteControlConsentPrompt;
    contents.emit('did-start-navigation', {}, 'http://localhost:5173/#/other', true, true);
    contents.emit('did-start-navigation', {}, 'https://example.com/', false, false);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    contents.emit('did-start-navigation', {}, 'http://localhost:5173/', false, true);
    expect(await pending).toBe(false);
    expect(send).toHaveBeenLastCalledWith(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_DISMISSED, payload.requestId);
    expect(answerPrompt(contents, payload.requestId, true)).toBe(false);
  });
  it('rejects subframe, foreign window, malformed, and boundary-pending consent answers', async () => {
    const { win, contents, send } = makeWindow({ id: 31 });
    const foreign = makeWindow({ id: 99 });
    const abort = new AbortController();
    const pending = promptRemoteControlConsent(win, 'Computer', 'Download', abort.signal);
    const payload = send.mock.calls[0]![1] as RemoteControlConsentPrompt;
    expect(() =>
      answerPrompt(contents, payload.requestId, true, {
        sender: contents,
        senderFrame: { ...contents.mainFrame, parent: contents.mainFrame },
      }),
    ).toThrow('PERMISSION_DENIED');
    expect(answerPrompt(foreign.contents, payload.requestId, true)).toBe(false);
    expect(answerPrompt(contents, payload.requestId, 'true')).toBe(false);
    expect(answerPrompt(contents, '', true)).toBe(false);
    expect(answerPrompt(contents, 'unknown-request', true)).toBe(false);
    promptMocks.boundaryPending = true;
    expect(answerPrompt(contents, payload.requestId, true)).toBe(false);
    promptMocks.boundaryPending = false;
    expect(answerPrompt(contents, payload.requestId, false)).toBe(true);
    expect(await pending).toBe(false);
  });
  it('uses the device ID when the received name is missing or empty after sanitizing', () => {
    for (const name of [undefined, '', ' \n\u202e\u200b ']) {
      expect(consentDeviceName(name, '12345678-abcd')).toBe('12345678');
    }
    expect(consentDeviceName('My laptop', '12345678-abcd')).toBe('My laptop');
  });
  it('enables only after a local acceptance and returns the persisted setting', async () => {
    const h = harness();
    await h.consent.receive('other', request());
    expect(h.enable).toHaveBeenCalledOnce();
    expect(h.send).toHaveBeenLastCalledWith('other', expect.objectContaining({ result: 'enabled', id }));
  });
  it('declines without writing and suppresses duplicate prompts', async () => {
    const h = harness(); h.prompt.mockResolvedValue(false);
    await h.consent.receive('other', request());
    await h.consent.receive('other', request());
    expect(h.send).toHaveBeenCalledWith('other', expect.objectContaining({ result: 'declined' }));
    expect(h.prompt).toHaveBeenCalledOnce(); expect(h.enable).not.toHaveBeenCalled();
    await h.consent.receive('other', { ...request(), id: id.replace('a', 'b') });
    expect(h.send).toHaveBeenLastCalledWith('other', expect.objectContaining({ result: 'busy' }));
  });
  it.each(['expire', 'reset', 'revoke', 'account-change'])('does not grant after %s while the dialog is open', async mode => {
    vi.useFakeTimers(); const h = harness();
    let decide!: (accepted: boolean) => void;
    h.prompt.mockImplementation(() => new Promise(resolve => { decide = resolve; }));
    const pending = h.consent.receive('other', request());
    if (mode === 'expire') await vi.advanceTimersByTimeAsync(45_000);
    if (mode === 'reset') h.consent.reset();
    if (mode === 'revoke') h.revoke();
    if (mode === 'account-change') h.switchAccount();
    decide(true); await pending;
    expect(h.enable).not.toHaveBeenCalled();
  });
  it('expires and admits another computer even when the consent prompt never settles', async () => {
    vi.useFakeTimers(); const h = harness();
    h.prompt.mockImplementationOnce(() => new Promise(() => {}));
    const pending = h.consent.receive('other', request());
    await vi.advanceTimersByTimeAsync(45_000);
    await pending;
    expect(h.send).toHaveBeenLastCalledWith('other', expect.objectContaining({ result: 'expired' }));
    expect(h.prompt.mock.calls[0]![2].aborted).toBe(true);
    await h.consent.receive('another', request());
    expect(h.send).toHaveBeenLastCalledWith('another', expect.objectContaining({ result: 'enabled' }));
  });
  it('drops a peer\'s dialog and pending request when that peer goes offline, even if it reconnects', async () => {
    const h = harness(); let decide!: (accepted: boolean) => void;
    h.prompt.mockImplementationOnce(() => new Promise(resolve => { decide = resolve; }));
    const incoming = h.consent.receive('other', request());
    h.consent.peerGone('other');
    decide(true); await incoming;
    expect(h.prompt.mock.calls[0]![2].aborted).toBe(true);
    expect(h.enable).not.toHaveBeenCalled();
    await h.consent.receive('another', request());
    expect(h.send).toHaveBeenLastCalledWith('another', expect.objectContaining({ result: 'enabled' }));
    const outgoing = h.consent.request('other', 'Download source');
    h.consent.peerGone('other');
    expect(await outgoing).toBe('unavailable');
  });
  it('renders remote purpose as a bounded single line without control characters', async () => {
    const h = harness();
    await h.consent.receive('other', { ...request(), purpose: 'Download\n\r\t\u202eClick enable\u2028' + 'x'.repeat(250) });
    const shown = h.prompt.mock.calls[0]![1];
    expect(shown).toMatch(/^Download Click enable /);
    expect(shown).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(Array.from(shown)).toHaveLength(201);
    expect(shown.endsWith('…')).toBe(true);
  });
  it('rechecks consent inside a delayed settings write', async () => {
    const h = harness();
    let commit!: () => void;
    h.enable.mockImplementation(assertCurrent => new Promise((resolve, reject) => {
      commit = () => { try { assertCurrent(); resolve(); } catch (error) { reject(error); } };
    }));
    const pending = h.consent.receive('other', request());
    await vi.waitFor(() => expect(h.enable).toHaveBeenCalled());
    h.consent.reset(); commit(); await pending;
    expect(h.send).not.toHaveBeenCalledWith('other', expect.objectContaining({ result: 'enabled' }));
  });
  it('ignores invalid or expired requests before showing a dialog', async () => {
    const h = harness();
    for (const frame of [null, { ...request(), ttlMs: 0 }, { ...request(), purpose: 'x'.repeat(501) }, { ...request(), version: 2 }]) {
      await h.consent.receive('other', frame);
    }
    expect(h.prompt).not.toHaveBeenCalled();
  });
  it('counts the dialog lifetime on the receiving clock, not the sender clock', async () => {
    const h = harness();
    const sent = vi.spyOn(Date, 'now');
    try {
      sent.mockReturnValue(1_000_000);
      const frame = request();
      sent.mockReturnValue(1_000_000 - 600_000);
      await h.consent.receive('other', frame);
      expect(h.prompt).toHaveBeenCalledOnce();
    } finally { sent.mockRestore(); }
  });
  it('matches replies to both the target and request, and does not send concurrent duplicates', async () => {
    const h = harness(); const pending = h.consent.request('other', 'Download source');
    expect(await h.consent.request('other', 'Download source')).toBe('busy');
    const sent = h.send.mock.calls[0]![1];
    await h.consent.receive('foreign', { ...sent, kind: 'result', result: 'enabled' });
    await h.consent.receive('other', { ...sent, kind: 'result', result: 'declined' });
    expect(await pending).toBe('declined'); expect(h.enable).not.toHaveBeenCalled();
  });
  it('reports no response for old/unreachable peers, and cancels on account teardown', async () => {
    vi.useFakeTimers(); const h = harness();
    const pending = h.consent.request('other', 'Download source');
    await vi.advanceTimersByTimeAsync(47_000); expect(await pending).toBe('no_response');
    const next = h.consent.request('other', 'Download source');
    h.consent.reset(); expect(await next).toBe('unavailable');
  });

  it('expires pre-revocation consent dialogs for untracked peers across external revoke->restore while preserving post-restore requests', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'consent-ext-revoke-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);

      const peer = 'peer-consent-only';
      const send = vi.fn();
      const pendingPrompts: Array<{ signal: AbortSignal; decide: (accepted: boolean) => void }> = [];
      const prompt = vi.fn((_peer: string, _purpose: string, signal: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          pendingPrompts.push({ signal, decide: resolve });
        }),
      );
      const enable = vi.fn(async (assertCurrent: () => void) => {
        assertCurrent();
        await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);
      });

      const consent = new RemoteControlConsent({
        scope: () => 'owner-a',
        app: () => 'cindy',
        authVersion: (deviceId) => {
          const settings = storeHolder.readDeviceLinkSettings();
          return {
            control: settings.remoteControlRevocationVersion ?? 0,
            device: effectiveControllerRevocationVersion(settings, deviceId),
          };
        },
        eligible: (deviceId) =>
          !storeHolder.readDeviceLinkSettings().revokedControllers.includes(deviceId),
        enabled: () => storeHolder.readDeviceLinkSettings().remoteControlEnabled,
        send,
        prompt,
        enable,
      });

      const fakeClient = {
        closeLink: vi.fn(),
        sendPresence: vi.fn(),
      };
      const poller = createExternalSettingsPoller({
        isOwner: () => true,
        getClient: () => fakeClient as never,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        syncRemoteControlAccessGeneration: vi.fn(),
        syncDeviceAccessGeneration: vi.fn(),
        bumpDeviceAccessGeneration: vi.fn(),
        noteControllerAccessAllowed: vi.fn(),
        getTrackedControllerIds: () => [],
        isControllerLinkBeforeRevocation: () => false,
        dropAllControllers: vi.fn(),
        dropControllersBeforeRevocation: vi.fn(() => []),
        forgetControllerInvokeState: vi.fn(),
        handleControllerOffline: vi.fn(),
        purgeRevokedController: vi.fn(),
        onControllerGone: (deviceId) => consent.peerRevoked(deviceId),
        reconcileConsentAuth: () => consent.reconcileAuth(),
      });

      poller.refreshBaseline();

      const req1 = consent.receive(peer, {
        version: 1,
        kind: 'request',
        id: '11111111-1111-1111-1111-111111111111',
        purpose: 'Old pre-revocation request',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(1));
      expect(pendingPrompts[0]!.signal.aborted).toBe(false);

      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, peer]);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((item) => item !== peer),
      );
      poller.poll();

      expect(pendingPrompts[0]!.signal.aborted).toBe(true);
      pendingPrompts[0]!.decide(true);
      await req1;
      expect(enable).not.toHaveBeenCalled();
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(false);

      const req2 = consent.receive(peer, {
        version: 1,
        kind: 'request',
        id: '22222222-2222-2222-2222-222222222222',
        purpose: 'Post-restore request',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(2));
      expect(pendingPrompts[1]!.signal.aborted).toBe(false);
      pendingPrompts[1]!.decide(true);
      await req2;
      expect(enable).toHaveBeenCalledTimes(1);
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
      expect(send).toHaveBeenLastCalledWith(
        peer,
        expect.objectContaining({
          id: '22222222-2222-2222-2222-222222222222',
          result: 'enabled',
        }),
      );

      const peer2 = 'peer-consent-before-poll';
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);
      poller.refreshBaseline();

      const req3 = consent.receive(peer2, {
        version: 1,
        kind: 'request',
        id: '33333333-3333-3333-3333-333333333333',
        purpose: 'Second stale request before poll',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(3));

      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, peer2]);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((item) => item !== peer2),
      );

      pendingPrompts[2]!.decide(true);
      await req3;
      expect(enable).toHaveBeenCalledTimes(1);
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(false);
      expect(send).toHaveBeenLastCalledWith(
        peer2,
        expect.objectContaining({
          id: '33333333-3333-3333-3333-333333333333',
          result: 'expired',
        }),
      );

      const req4 = consent.receive(peer2, {
        version: 1,
        kind: 'request',
        id: '44444444-4444-4444-4444-444444444444',
        purpose: 'Fresh post-restore request before delayed poll',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(4));
      poller.poll();
      expect(pendingPrompts[3]!.signal.aborted).toBe(false);

      pendingPrompts[3]!.decide(true);
      await req4;
      expect(enable).toHaveBeenCalledTimes(2);
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
      expect(send).toHaveBeenLastCalledWith(
        peer2,
        expect.objectContaining({
          id: '44444444-4444-4444-4444-444444444444',
          result: 'enabled',
        }),
      );
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  it('fences consent across global disable, remote link-close revoked while online, and floor-only evicted outgoing retries', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'consent-matrix-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
        maxControllerRevocationVersions: 2,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
        maxControllerRevocationVersions: 2,
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);

      const revokedByRemote = new Set<string>();
      const send = vi.fn();
      const pendingPrompts: Array<{ signal: AbortSignal; decide: (accepted: boolean) => void }> = [];
      const prompt = vi.fn((_peer: string, _purpose: string, signal: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          pendingPrompts.push({ signal, decide: resolve });
        }),
      );
      let holdEnableLock = false;
      let releaseEnableLock!: () => void;
      let enableLockEntered: (() => void) | null = null;
      const enable = vi.fn(async (assertCurrent: () => void) => {
        if (holdEnableLock) {
          enableLockEntered?.();
          await new Promise<void>((resolve) => {
            releaseEnableLock = resolve;
          });
        }
        await storeHolder.updateDeviceLinkSetting('remoteControlEnabled', () => {
          assertCurrent();
          return true;
        });
      });

      const consent = new RemoteControlConsent({
        scope: () => 'owner-a',
        app: () => 'cindy',
        authVersion: (deviceId) => {
          const settings = storeHolder.readDeviceLinkSettings();
          return {
            control: settings.remoteControlRevocationVersion ?? 0,
            device: effectiveControllerRevocationVersion(settings, deviceId),
          };
        },
        eligible: (deviceId) =>
          !revokedByRemote.has(deviceId) &&
          !storeHolder.readDeviceLinkSettings().revokedControllers.includes(deviceId),
        enabled: () => storeHolder.readDeviceLinkSettings().remoteControlEnabled,
        send,
        prompt,
        enable,
      });

      const fakeClient = {
        closeLink: vi.fn(),
        sendPresence: vi.fn(),
      };
      const poller = createExternalSettingsPoller({
        isOwner: () => true,
        getClient: () => fakeClient as never,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        syncRemoteControlAccessGeneration: vi.fn(),
        syncDeviceAccessGeneration: vi.fn(),
        bumpDeviceAccessGeneration: vi.fn(),
        noteControllerAccessAllowed: vi.fn(),
        getTrackedControllerIds: () => [],
        isControllerLinkBeforeRevocation: () => false,
        dropAllControllers: vi.fn(),
        dropControllersBeforeRevocation: vi.fn(() => []),
        forgetControllerInvokeState: vi.fn(),
        handleControllerOffline: vi.fn(),
        purgeRevokedController: vi.fn(),
        onControllerGone: (deviceId) => consent.peerRevoked(deviceId),
        reconcileConsentAuth: () => consent.reconcileAuth(),
      });

      poller.refreshBaseline();
      const peerGlobal = 'peer-global-only';

      const reqLock = consent.receive(peerGlobal, {
        version: 1,
        kind: 'request',
        id: 'aaaa1111-1111-1111-1111-111111111111',
        purpose: 'Before global disable (lock race)',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(1));
      holdEnableLock = true;
      const enteredLock = new Promise<void>((resolve) => {
        enableLockEntered = resolve;
      });
      pendingPrompts[0]!.decide(true);
      await enteredLock;

      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', true);
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', false);
      expect(storeHolder.readDeviceLinkSettings().remoteControlRevocationVersion).toBe(1);
      expect(
        effectiveControllerRevocationVersion(storeHolder.readDeviceLinkSettings(), peerGlobal),
      ).toBe(0);

      holdEnableLock = false;
      releaseEnableLock();
      await reqLock;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(false);
      expect(send).toHaveBeenLastCalledWith(
        peerGlobal,
        expect.objectContaining({ id: 'aaaa1111-1111-1111-1111-111111111111', result: 'expired' }),
      );

      poller.refreshBaseline();
      const reqPoll = consent.receive(peerGlobal, {
        version: 1,
        kind: 'request',
        id: 'aaaa2222-2222-2222-2222-222222222222',
        purpose: 'Before second global disable',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(2));
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', true);
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', false);
      poller.poll();
      expect(pendingPrompts[1]!.signal.aborted).toBe(true);
      pendingPrompts[1]!.decide(true);
      await reqPoll;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(false);

      const reqAfterGlobal = consent.receive(peerGlobal, {
        version: 1,
        kind: 'request',
        id: 'aaaa3333-3333-3333-3333-333333333333',
        purpose: 'After global disable',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(3));
      expect(pendingPrompts[2]!.signal.aborted).toBe(false);
      pendingPrompts[2]!.decide(true);
      await reqAfterGlobal;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
      expect(send).toHaveBeenLastCalledWith(
        peerGlobal,
        expect.objectContaining({ id: 'aaaa3333-3333-3333-3333-333333333333', result: 'enabled' }),
      );

      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);
      const peerRemote = 'peer-remote-revoked';
      const declinedIncoming = consent.receive(peerRemote, {
        version: 1,
        kind: 'request',
        id: 'bbbb0000-0000-0000-0000-000000000000',
        purpose: 'Seed cooldown before remote revoke',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(4));
      pendingPrompts[3]!.decide(false);
      await declinedIncoming;

      send.mockClear();
      const outgoingBeforeRevoke = consent.request(peerRemote, 'Need remote control');
      const oldSent = send.mock.calls[0]![1] as { id: string };

      revokedByRemote.add(peerRemote);
      consent.peerRevoked(peerRemote);
      await expect(outgoingBeforeRevoke).resolves.toBe('unavailable');

      revokedByRemote.delete(peerRemote);

      await consent.receive(peerRemote, {
        version: 1,
        kind: 'result',
        id: oldSent.id,
        result: 'enabled',
      });

      send.mockClear();
      const outgoingAfterRestore = consent.request(peerRemote, 'Retry after remote restore');
      const freshSent = send.mock.calls[0]![1] as { id: string };
      expect(freshSent.id).not.toBe(oldSent.id);
      await consent.receive(peerRemote, {
        version: 1,
        kind: 'result',
        id: freshSent.id,
        result: 'enabled',
      });
      await expect(outgoingAfterRestore).resolves.toBe('enabled');

      const incomingAfterRemoteRevoke = consent.receive(peerRemote, {
        version: 1,
        kind: 'request',
        id: 'bbbb1111-1111-1111-1111-111111111111',
        purpose: 'Fresh incoming after remote revoke',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(5));
      pendingPrompts[4]!.decide(true);
      await incomingAfterRemoteRevoke;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);

      const peerFloor = 'peer-floor-only';
      const revokeAndRestoreAndEvict = async (tag: string) => {
        for (const target of [peerFloor, `evict-${tag}-1`, `evict-${tag}-2`, `evict-${tag}-3`]) {
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [
            ...ids,
            target,
          ]);
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
            ids.filter((item) => item !== target),
          );
        }
        const latest = storeHolder.readDeviceLinkSettings();
        expect(Object.prototype.hasOwnProperty.call(latest.controllerRevocationVersions ?? {}, peerFloor)).toBe(false);
        expect(latest.controllerRevocationFloor ?? 0).toBeGreaterThan(0);
      };

      poller.refreshBaseline();
      send.mockClear();
      const staleReqA = consent.request(peerFloor, 'Before floor eviction A');
      const staleIdA = (send.mock.calls[0]![1] as { id: string }).id;
      await revokeAndRestoreAndEvict('a');

      send.mockClear();
      const retryReqA = consent.request(peerFloor, 'Retry immediately before poll');
      await expect(staleReqA).resolves.toBe('unavailable');
      const retryIdA = (send.mock.calls[0]![1] as { id: string }).id;
      expect(retryIdA).not.toBe(staleIdA);
      await consent.receive(peerFloor, {
        version: 1,
        kind: 'result',
        id: retryIdA,
        result: 'enabled',
      });
      await expect(retryReqA).resolves.toBe('enabled');

      send.mockClear();
      const staleReqB = consent.request(peerFloor, 'Before floor eviction B');
      const staleIdB = (send.mock.calls[0]![1] as { id: string }).id;
      await revokeAndRestoreAndEvict('b');
      await consent.receive(peerFloor, {
        version: 1,
        kind: 'result',
        id: staleIdB,
        result: 'enabled',
      });
      await expect(staleReqB).resolves.toBe('unavailable');

      poller.refreshBaseline();
      const staleReqC = consent.request(peerFloor, 'Before floor-only poll');
      await revokeAndRestoreAndEvict('c');
      poller.poll();
      await expect(staleReqC).resolves.toBe('unavailable');
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  it('preserves valid outgoing consent across delayed global toggle poll and lets peer B open consent before poll when peer A dialog is revoked', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'consent-global-two-peer-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const send = vi.fn();
      const pendingPrompts: Array<{
        peer: string;
        signal: AbortSignal;
        decide: (accepted: boolean) => void;
      }> = [];
      const prompt = vi.fn((peer: string, _purpose: string, signal: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          pendingPrompts.push({ peer, signal, decide: resolve });
        }),
      );
      const enable = vi.fn(async (assertCurrent: () => void) => {
        await storeHolder.updateDeviceLinkSetting('remoteControlEnabled', () => {
          assertCurrent();
          return true;
        });
      });

      const consent = new RemoteControlConsent({
        scope: () => 'owner-a',
        app: () => 'cindy',
        authVersion: (deviceId) => {
          const settings = storeHolder.readDeviceLinkSettings();
          return {
            control: settings.remoteControlRevocationVersion ?? 0,
            device: effectiveControllerRevocationVersion(settings, deviceId),
          };
        },
        eligible: (deviceId) =>
          !storeHolder.readDeviceLinkSettings().revokedControllers.includes(deviceId),
        enabled: () => storeHolder.readDeviceLinkSettings().remoteControlEnabled,
        send,
        prompt,
        enable,
      });

      const peerDual = 'peer-dual-direction';
      const handleControllerOffline = vi.fn();
      const dropControllersBeforeRevocation = vi.fn(() => [peerDual]);
      const fakeClient = {
        closeLink: vi.fn(),
        sendPresence: vi.fn(),
      };
      const poller = createExternalSettingsPoller({
        isOwner: () => true,
        getClient: () => fakeClient as never,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        syncRemoteControlAccessGeneration: vi.fn(),
        syncDeviceAccessGeneration: vi.fn(),
        bumpDeviceAccessGeneration: vi.fn(),
        noteControllerAccessAllowed: vi.fn(),
        getTrackedControllerIds: () => [peerDual],
        isControllerLinkBeforeRevocation: () => true,
        dropAllControllers: vi.fn(),
        dropControllersBeforeRevocation,
        forgetControllerInvokeState: vi.fn(),
        handleControllerOffline,
        purgeRevokedController: vi.fn(),
        onControllerGone: (deviceId) => consent.peerRevoked(deviceId),
        reconcileConsentAuth: () => consent.reconcileAuth(),
      });

      poller.refreshBaseline();
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', false);
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', true);

      send.mockClear();
      const outgoing = consent.request(peerDual, 'Need remote control on peerDual');
      const sentReq = send.mock.calls[0]![1] as { id: string };

      poller.poll();
      expect(dropControllersBeforeRevocation).toHaveBeenCalledTimes(1);
      expect(handleControllerOffline).toHaveBeenCalledWith(peerDual);

      await consent.receive(peerDual, {
        version: 1,
        kind: 'result',
        id: sentReq.id,
        result: 'enabled',
      });
      await expect(outgoing).resolves.toBe('enabled');

      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);
      const peerA = 'peer-stale-a';
      const peerB = 'peer-fresh-b';
      const reqA = consent.receive(peerA, {
        version: 1,
        kind: 'request',
        id: 'cccc1111-1111-1111-1111-111111111111',
        purpose: 'Peer A before revoke',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(1));
      expect(pendingPrompts[0]!.peer).toBe(peerA);

      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, peerA]);

      send.mockClear();
      const reqB = consent.receive(peerB, {
        version: 1,
        kind: 'request',
        id: 'cccc2222-2222-2222-2222-222222222222',
        purpose: 'Peer B before poll',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(2));
      expect(pendingPrompts[0]!.signal.aborted).toBe(true);
      expect(pendingPrompts[1]!.peer).toBe(peerB);
      expect(pendingPrompts[1]!.signal.aborted).toBe(false);
      expect(send).not.toHaveBeenCalledWith(peerB, expect.objectContaining({ result: 'busy' }));

      pendingPrompts[0]!.decide(true);
      await reqA;
      pendingPrompts[1]!.decide(true);
      await reqB;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
      expect(send).toHaveBeenLastCalledWith(
        peerB,
        expect.objectContaining({ id: 'cccc2222-2222-2222-2222-222222222222', result: 'enabled' }),
      );

      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', false);
      const peerA2 = 'peer-stale-a2';
      const peerB2 = 'peer-fresh-b2';
      const reqA2 = consent.receive(peerA2, {
        version: 1,
        kind: 'request',
        id: 'cccc3333-3333-3333-3333-333333333333',
        purpose: 'Peer A2 before revoke+restore',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(3));

      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, peerA2]);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((item) => item !== peerA2),
      );

      send.mockClear();
      const reqB2 = consent.receive(peerB2, {
        version: 1,
        kind: 'request',
        id: 'cccc4444-4444-4444-4444-444444444444',
        purpose: 'Peer B2 before poll',
        ttlMs: 45_000,
      });
      await vi.waitFor(() => expect(pendingPrompts).toHaveLength(4));
      expect(pendingPrompts[2]!.signal.aborted).toBe(true);
      expect(pendingPrompts[3]!.peer).toBe(peerB2);
      expect(pendingPrompts[3]!.signal.aborted).toBe(false);
      expect(send).not.toHaveBeenCalledWith(peerB2, expect.objectContaining({ result: 'busy' }));

      pendingPrompts[2]!.decide(true);
      await reqA2;
      pendingPrompts[3]!.decide(true);
      await reqB2;
      expect(storeHolder.readDeviceLinkSettings().remoteControlEnabled).toBe(true);
      expect(send).toHaveBeenLastCalledWith(
        peerB2,
        expect.objectContaining({ id: 'cccc4444-4444-4444-4444-444444444444', result: 'enabled' }),
      );
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  it('notifies onPeerRestored and sends presence for externally restored and revoked-then-restored untracked controllers', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-external-restore-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);
      await storeHolder.updateDeviceLinkSetting('revokedControllers', () => ['peer-restored']);

      const onPeerRestored = vi.fn();
      const fakeClient = { closeLink: vi.fn(), sendPresence: vi.fn() };
      const poller = createExternalSettingsPoller({
        isOwner: () => true,
        getClient: () => fakeClient as never,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        syncRemoteControlAccessGeneration: vi.fn(() => 0),
        syncDeviceAccessGeneration: vi.fn(() => 0),
        bumpDeviceAccessGeneration: vi.fn(() => 0),
        noteControllerAccessAllowed: vi.fn(),
        getTrackedControllerIds: () => [],
        isControllerLinkBeforeRevocation: () => false,
        dropAllControllers: vi.fn(),
        dropControllersBeforeRevocation: vi.fn(() => []),
        forgetControllerInvokeState: vi.fn(),
        handleControllerOffline: vi.fn(),
        purgeRevokedController: vi.fn(),
        onPeerRestored,
      });

      poller.refreshBaseline();
      await storeExternal.updateDeviceLinkSetting('revokedControllers', () => []);
      poller.poll();
      expect(onPeerRestored).toHaveBeenCalledExactlyOnceWith('peer-restored');
      expect(fakeClient.sendPresence).toHaveBeenCalledTimes(1);

      onPeerRestored.mockClear();
      fakeClient.sendPresence.mockClear();
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-untracked']);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => ids.filter((id) => id !== 'peer-untracked'));
      poller.poll();
      expect(onPeerRestored).toHaveBeenCalledExactlyOnceWith('peer-untracked');
      expect(fakeClient.sendPresence).toHaveBeenCalledTimes(1);

      onPeerRestored.mockClear();
      fakeClient.sendPresence.mockClear();
      fakeClient.closeLink.mockClear();
      await storeHolder.updateDeviceLinkSetting('revokedControllers', () => ['peer-a']);
      poller.refreshBaseline();
      await storeHolder.updateDeviceLinkSetting('revokedControllers', (ids) => ids.filter((id) => id !== 'peer-a'));
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-b']);
      poller.markControllerRestoredBaseline('peer-a');
      poller.poll(undefined, true);
      expect(onPeerRestored).not.toHaveBeenCalled();
      expect(fakeClient.sendPresence).not.toHaveBeenCalled();
      expect(fakeClient.closeLink).toHaveBeenCalledExactlyOnceWith('peer-b', 'revoked', 'inbound');
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });
});
