import { describe, expect, it, vi } from 'vitest';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import { MODEL_CONNECTION_HEADER } from '../../../shared/officialModelPaging.js';
import {
  createHostPluginConfirmationsBridge,
  type HostPluginPromptStream,
} from '../hostPluginConfirmationsCore.js';

interface FakeWindow {
  readonly id: string;
  readonly sender: { readonly id: string };
  documentId: string | null;
  trusted: boolean;
  destroyed: boolean;
  readonly sent: Array<{ channel: string; payload: unknown; ownerStamp?: HostIpcOwnerStamp }>;
  cancel(): void;
}

function createHarness() {
  let main: FakeWindow | null = null;
  const secondary = new Set<FakeWindow>();
  const owner: HostIpcOwnerStamp = { dataOwnerId: 'owner-1', ownerGeneration: 3 };
  let activeOwner: HostIpcOwnerStamp | null = owner;
  let streamController = new AbortController();
  let stream: HostPluginPromptStream | undefined = {
    id: 'stream-1',
    signal: streamController.signal,
    owner,
  };
  const windows = new Map<string, FakeWindow>();
  let fallbackWindow: FakeWindow | null = null;
  const cancelCalls: Array<{
    path: string;
    body: Record<string, unknown>;
    headers?: Record<string, string>;
  }> = [];

  function addWindow(id: string, documentId: string | null): FakeWindow {
    let onCancel: (() => void) | undefined;
    const win: FakeWindow = {
      id,
      sender: { id: `sender-${id}` },
      documentId,
      trusted: true,
      destroyed: false,
      sent: [],
      cancel() {
        onCancel?.();
      },
    };
    windows.set(id, win);
    if (!fallbackWindow) main = fallbackWindow = win;
    const registerCancel = (fn: () => void) => {
      onCancel = fn;
    };
    watchCallbacks.set(win, registerCancel);
    return win;
  }

  const watchCallbacks = new WeakMap<FakeWindow, (fn: () => void) => void>();
  const bridge = createHostPluginConfirmationsBridge<FakeWindow, FakeWindow['sender']>({
    readStream: () => stream,
    readOwner: () => activeOwner,
    findDocumentWindow: (documentId) =>
      [...windows.values()].find(win => !win.destroyed && win.trusted && win.documentId === documentId),
    getFallbackWindow: () => fallbackWindow,
    getMainWindow: () => main,
    isSecondaryWindow: win => secondary.has(win),
    isTrustedWindow: (win): win is FakeWindow => Boolean(win && win.trusted && !win.destroyed),
    isWindowDestroyed: (win) => win.destroyed,
    matchesSender: (win, sender) => win.sender === sender,
    currentDocumentIdForSender: (sender) => {
      const win = [...windows.values()].find(candidate => candidate.sender === sender);
      return win && !win.destroyed ? win.documentId : null;
    },
    sendToWindow: (win, channel, payload, ownerStamp) => {
      win.sent.push({ channel, payload, ...(ownerStamp !== undefined ? { ownerStamp } : {}) });
    },
    watchWindow: (win, onCancel) => {
      watchCallbacks.get(win)?.(onCancel);
    },
    cancelHostPrompt: (path, body, headers) => {
      cancelCalls.push({ path, body, headers });
    },
  });

  return {
    bridge,
    owner,
    addWindow,
    cancelCalls,
    setOwner(next: HostIpcOwnerStamp | null) {
      activeOwner = next;
    },
    setStream(next: HostPluginPromptStream | undefined) {
      stream = next;
    },
    abortStream() {
      streamController.abort();
      streamController = new AbortController();
    },
    secondary,
    setMain(win: FakeWindow | null) { main = win; },
    setFallback(win: FakeWindow | null) {
      fallbackWindow = win;
    },
  };
}

describe('hostPluginConfirmationsCore', () => {
  it.each(['resourceUsageWindow', 'sidebarWindow'])('routes global confirmation away from focused %s', role => {
    const h = createHarness();
    const main = h.addWindow('main', 'doc-main');
    const auxiliary = h.addWindow(role, 'doc-auxiliary');
    h.setFallback(auxiliary);
    const payload = { requestId: 'add-host' };

    expect(h.bridge.handleHostPrompt('ghosts:confirm-request', payload)).toBe(true);
    expect(main.sent).toEqual([{ channel: 'ghosts:confirm-request', payload }]);
    expect(auxiliary.sent).toEqual([]);
    expect(h.bridge.authorizeResolve(auxiliary.sender, 'ghosts:confirm:resolve', [payload]).authorized).toBe(false);
    expect(h.bridge.authorizeResolve(main.sender, 'ghosts:confirm:resolve', [payload]).authorized).toBe(true);
  });

  it('prefers the focused secondary task window and leaves bound requests on their document', () => {
    const h = createHarness();
    const main = h.addWindow('main', 'doc-main');
    const second = h.addWindow('second', 'doc-second');
    h.secondary.add(second);
    h.setFallback(second);
    const channel = 'ghosts:confirm-request';
    const global = { requestId: 'add-host' };
    const bound = { requestId: 'bound', document: 'doc-main', streamId: 'stream-1', ownerStamp: h.owner };

    expect(h.bridge.handleHostPrompt(channel, global)).toBe(true);
    expect(h.bridge.handleHostPrompt(channel, bound)).toBe(true);
    expect(second.sent).toEqual([{ channel, payload: global }]);
    expect(main.sent).toEqual([{ channel, payload: bound }]);
  });

  it('declines immediately when only the auxiliary window remains', () => {
    const h = createHarness();
    const auxiliary = h.addWindow('sidebarWindow', 'doc-auxiliary');
    h.setMain(null);
    expect(h.bridge.handleHostPrompt('ghosts:confirm-request', { requestId: 'add-host' })).toBe(false);
    expect(auxiliary.sent).toEqual([]);
    expect(h.cancelCalls).toEqual([
      { path: '/api/ghosts/confirm/resolve', body: { requestId: 'add-host', confirmed: false } },
    ]);
  });

  it.each([
    ['ghosts:confirm-request', 'ghosts:confirm-dismissed'],
    ['ghosts:install-consent:request', 'ghosts:install-consent:dismissed'],
    ['ghosts:form-request', 'ghosts:form-dismissed'],
    ['ghosts:model-picker:request', 'ghosts:model-picker:dismissed'],
    ['forge-oidc-install:confirm-request', 'forge-oidc-install:confirm-dismissed'],
    ['plugin-publisher:confirm', 'plugin-publisher:confirm'],
  ] as const)('routes document-bound %s only to its original live window and dismisses it', (channel, dismissChannel) => {
    const h = createHarness();
    const winA = h.addWindow('a', 'doc-a');
    const winB = h.addWindow('b', 'doc-b');
    const payload = {
      requestId: 'req-1',
      document: 'doc-a',
      streamId: 'stream-1',
      ownerStamp: h.owner,
    };

    expect(h.bridge.handleHostPrompt(channel, payload)).toBe(true);
    expect(h.bridge.handleHostPrompt(channel, payload)).toBe(false);
    expect(winA.sent).toEqual([{ channel, payload }]);
    expect(winB.sent).toEqual([]);

    const wrongWindowDismiss = channel === 'plugin-publisher:confirm'
      ? { dismissed: 'req-1', document: 'doc-b', streamId: 'stream-1', ownerStamp: h.owner }
      : { requestId: 'req-1', document: 'doc-b', streamId: 'stream-1', ownerStamp: h.owner };
    expect(h.bridge.handleHostPrompt(dismissChannel, wrongWindowDismiss)).toBe(false);
    expect(winA.sent).toHaveLength(1);

    const rightDismiss = channel === 'plugin-publisher:confirm'
      ? { dismissed: 'req-1', document: 'doc-a', streamId: 'stream-1', ownerStamp: h.owner }
      : { requestId: 'req-1', document: 'doc-a', streamId: 'stream-1', ownerStamp: h.owner };
    expect(h.bridge.handleHostPrompt(dismissChannel, rightDismiss)).toBe(true);
    expect(winA.sent).toEqual([
      { channel, payload },
      { channel: dismissChannel, payload: rightDismiss },
    ]);
    expect(h.bridge.handleHostPrompt(dismissChannel, rightDismiss)).toBe(false);
  });

  it('rejects document-bound prompts when stream, owner, document or trust fails', () => {
    const h = createHarness();
    const winA = h.addWindow('a', 'doc-a');
    const base = { requestId: 'req-x', document: 'doc-a', streamId: 'stream-1', ownerStamp: h.owner };

    expect(h.bridge.handleHostPrompt('ghosts:form-request', { ...base, streamId: 'wrong-stream' })).toBe(false);
    expect(h.bridge.handleHostPrompt('ghosts:form-request', { ...base, document: 'missing-doc' })).toBe(false);
    expect(h.bridge.handleHostPrompt('ghosts:form-request', {
      ...base,
      ownerStamp: { dataOwnerId: 'owner-2', ownerGeneration: 3 },
    })).toBe(false);

    winA.trusted = false;
    expect(h.bridge.handleHostPrompt('ghosts:form-request', base)).toBe(false);
    winA.trusted = true;

    h.setOwner(null);
    expect(h.bridge.handleHostPrompt('ghosts:form-request', base)).toBe(false);
    h.setOwner(h.owner);

    h.abortStream();
    expect(h.bridge.handleHostPrompt('ghosts:form-request', base)).toBe(false);
    expect(winA.sent).toEqual([]);
  });

  it('delivers attached publisher progress only to the original document window and never broadcasts it', () => {
    const h = createHarness();
    const winA = h.addWindow('a', 'doc-a');
    const winB = h.addWindow('b', 'doc-b');
    const progress = { transferId: 't-1', uploadId: null, stage: 'confirming' };
    const routed = { ...progress, document: 'doc-a', streamId: 'stream-1', ownerStamp: h.owner };

    expect(h.bridge.handleHostPrompt('plugin-publisher:progress', routed)).toBe(true);
    expect(h.bridge.handleHostPrompt('plugin-publisher:progress', { ...routed, stage: 'succeeded' })).toBe(true);
    expect(winA.sent).toEqual([
      { channel: 'plugin-publisher:progress', payload: progress },
      { channel: 'plugin-publisher:progress', payload: { ...progress, stage: 'succeeded' } },
    ]);

    expect(h.bridge.handleHostPrompt('plugin-publisher:progress', progress)).toBe(false);
    expect(h.bridge.handleHostPrompt('plugin-publisher:progress', { ...routed, streamId: 'wrong-stream' })).toBe(false);
    expect(h.bridge.handleHostPrompt('plugin-publisher:progress', { ...routed, document: 'retired-doc' })).toBe(false);
    expect(h.bridge.handleHostPrompt('plugin-publisher:progress', {
      ...routed,
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 4 },
    })).toBe(false);
    winA.documentId = 'doc-a2';
    expect(h.bridge.handleHostPrompt('plugin-publisher:progress', routed)).toBe(false);
    h.abortStream();
    winA.documentId = 'doc-a';
    expect(h.bridge.handleHostPrompt('plugin-publisher:progress', routed)).toBe(false);
    expect(winA.sent).toHaveLength(2);
    expect(winB.sent).toEqual([]);
  });

  it('delivers GitHub release progress only to the original document window with ownerStamp and rejects mismatched frames', () => {
    const h = createHarness();
    const winA = h.addWindow('a', 'doc-a');
    const winB = h.addWindow('b', 'doc-b');
    const progress = {
      instanceId: 'install:11111111-1111-1111-1111-111111111111',
      progress: { phase: 'downloading', loaded: 50, total: 100, percent: 50 },
    };
    const routed = { ...progress, document: 'doc-a', streamId: 'stream-1', ownerStamp: h.owner };

    expect(h.bridge.handleHostPrompt('ghosts:github-release:progress', routed)).toBe(true);
    expect(winA.sent).toEqual([
      { channel: 'ghosts:github-release:progress', payload: progress, ownerStamp: h.owner },
    ]);

    expect(h.bridge.handleHostPrompt('ghosts:github-release:progress', progress)).toBe(false);
    expect(h.bridge.handleHostPrompt('ghosts:github-release:progress', { ...routed, streamId: 'wrong-stream' })).toBe(false);
    expect(h.bridge.handleHostPrompt('ghosts:github-release:progress', { ...routed, document: 'doc-missing' })).toBe(false);
    expect(h.bridge.handleHostPrompt('ghosts:github-release:progress', {
      ...routed,
      ownerStamp: { dataOwnerId: 'owner-2', ownerGeneration: 3 },
    })).toBe(false);
    expect(winA.sent).toHaveLength(1);
    expect(winB.sent).toEqual([]);
  });

  it('forbids documentless prompts for form, model-picker and publisher while allowing global confirm/install fallback', () => {
    const h = createHarness();
    const winA = h.addWindow('a', 'doc-a');

    expect(h.bridge.handleHostPrompt('ghosts:form-request', { requestId: 'f1' })).toBe(false);
    expect(h.bridge.handleHostPrompt('ghosts:model-picker:request', { requestId: 'm1' })).toBe(false);
    expect(h.bridge.handleHostPrompt('forge-oidc-install:confirm-request', { requestId: 'fo1' })).toBe(false);
    expect(h.bridge.handleHostPrompt('plugin-publisher:confirm', { requestId: 'p1' })).toBe(false);
    expect(winA.sent).toEqual([]);

    expect(h.bridge.handleHostPrompt('ghosts:confirm-request', { requestId: 'c1' })).toBe(true);
    expect(winA.sent).toEqual([{ channel: 'ghosts:confirm-request', payload: { requestId: 'c1' } }]);

    h.setMain(null);
    h.setFallback(null);
    expect(h.bridge.handleHostPrompt('ghosts:install-consent:request', { requestId: 'i1' })).toBe(false);
    expect(h.cancelCalls).toEqual([
      { path: '/api/ghosts/install-consent/resolve', body: { requestId: 'i1', confirmed: false }, headers: undefined },
    ]);
  });

  it('authorizes resolve only for the original live window and passes document+stream headers', () => {
    const h = createHarness();
    const winA = h.addWindow('a', 'doc-a');
    const winB = h.addWindow('b', 'doc-b');
    const payload = {
      requestId: 'install-1',
      document: 'doc-a',
      streamId: 'stream-1',
      ownerStamp: h.owner,
    };

    expect(h.bridge.handleHostPrompt('ghosts:install-consent:request', payload)).toBe(true);
    expect(h.bridge.authorizeResolve(winB.sender, 'ghosts:install-consent:resolve', [{ requestId: 'install-1' }])).toEqual({
      authorized: false,
    });
    expect(h.bridge.authorizeResolve(winA.sender, 'ghosts:confirm:resolve', [{ requestId: 'install-1' }])).toEqual({
      authorized: false,
    });
    expect(h.bridge.authorizeResolve(winA.sender, 'ghosts:install-consent:resolve', [{ requestId: 'install-1' }])).toEqual({
      authorized: true,
      headers: {
        [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc-a',
        [MODEL_CONNECTION_HEADER]: 'stream-1',
      },
    });

    winA.documentId = 'doc-a-navigated';
    expect(h.bridge.authorizeResolve(winA.sender, 'ghosts:install-consent:resolve', [{ requestId: 'install-1' }])).toEqual({
      authorized: false,
    });
  });

  it('cancels document-scoped prompts with cancel:true + headers without faking user decline, and dismisses all prompt channels', () => {
    const h = createHarness();
    const winA = h.addWindow('a', 'doc-a');
    const winB = h.addWindow('b', 'doc-b');

    expect(h.bridge.handleHostPrompt('ghosts:install-consent:request', {
      requestId: 'doc-install',
      document: 'doc-a',
      streamId: 'stream-1',
      ownerStamp: h.owner,
    })).toBe(true);
    expect(h.bridge.handleHostPrompt('ghosts:confirm-request', { requestId: 'global-confirm' })).toBe(true);
    expect(h.bridge.handleHostPrompt('ghosts:form-request', {
      requestId: 'doc-form',
      document: 'doc-a',
      streamId: 'stream-1',
      ownerStamp: h.owner,
    })).toBe(true);
    expect(h.bridge.handleHostPrompt('ghosts:model-picker:request', {
      requestId: 'doc-picker',
      document: 'doc-a',
      streamId: 'stream-1',
      ownerStamp: h.owner,
    })).toBe(true);
    expect(h.bridge.handleHostPrompt('forge-oidc-install:confirm-request', {
      requestId: 'doc-forge',
      document: 'doc-a',
      streamId: 'stream-1',
      ownerStamp: h.owner,
    })).toBe(true);
    expect(h.bridge.handleHostPrompt('plugin-publisher:confirm', {
      requestId: 'doc-pub',
      document: 'doc-a',
      streamId: 'stream-1',
      ownerStamp: h.owner,
    })).toBe(true);
    expect(h.bridge.handleHostPrompt('ghosts:form-request', {
      requestId: 'other-window-form',
      document: 'doc-b',
      streamId: 'stream-1',
      ownerStamp: h.owner,
    })).toBe(true);

    winA.sent.length = 0;
    winA.cancel();

    expect(h.cancelCalls).toEqual([
      {
        path: '/api/ghosts/install-consent/resolve',
        body: { requestId: 'doc-install', cancel: true },
        headers: {
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc-a',
          [MODEL_CONNECTION_HEADER]: 'stream-1',
        },
      },
      {
        path: '/api/ghosts/confirm/resolve',
        body: { requestId: 'global-confirm', confirmed: false },
        headers: undefined,
      },
    ]);
    expect(winA.sent).toEqual([
      { channel: 'ghosts:install-consent:dismissed', payload: { requestId: 'doc-install' } },
      { channel: 'ghosts:confirm-dismissed', payload: { requestId: 'global-confirm' } },
      { channel: 'ghosts:form-dismissed', payload: { requestId: 'doc-form' } },
      { channel: 'ghosts:model-picker:dismissed', payload: { requestId: 'doc-picker' } },
      { channel: 'forge-oidc-install:confirm-dismissed', payload: { requestId: 'doc-forge' } },
      { channel: 'plugin-publisher:confirm', payload: { dismissed: 'doc-pub' } },
    ]);
    expect(winB.sent).toHaveLength(1);

    winB.sent.length = 0;
    h.bridge.dismissAll();
    expect(winB.sent).toEqual([
      { channel: 'ghosts:form-dismissed', payload: { requestId: 'other-window-form' } },
    ]);
  });

  it('watches each window only once across multiple prompts', () => {
    const watchWindow = vi.fn();
    const owner: HostIpcOwnerStamp = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
    const win = { id: 'w', sender: 's' };
    const bridge = createHostPluginConfirmationsBridge<typeof win, string>({
      readStream: () => ({ id: 's1', signal: new AbortController().signal, owner }),
      readOwner: () => owner,
      findDocumentWindow: () => win,
      getFallbackWindow: () => win,
      getMainWindow: () => win,
      isSecondaryWindow: () => false,
      isTrustedWindow: (candidate): candidate is typeof win => candidate === win,
      isWindowDestroyed: () => false,
      matchesSender: (_w, sender) => sender === 's',
      currentDocumentIdForSender: () => 'd1',
      sendToWindow: () => {},
      watchWindow,
      cancelHostPrompt: () => {},
    });

    expect(bridge.handleHostPrompt('ghosts:form-request', { requestId: 'r1', document: 'd1', streamId: 's1', ownerStamp: owner })).toBe(true);
    expect(bridge.handleHostPrompt('ghosts:model-picker:request', { requestId: 'r2', document: 'd1', streamId: 's1', ownerStamp: owner })).toBe(true);
    expect(watchWindow).toHaveBeenCalledTimes(1);
  });
});
