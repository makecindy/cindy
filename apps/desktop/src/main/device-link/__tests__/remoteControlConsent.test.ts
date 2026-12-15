import { EventEmitter } from 'node:events';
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
});
