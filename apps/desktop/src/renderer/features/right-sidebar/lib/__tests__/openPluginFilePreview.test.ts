import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ghosts: [] as unknown[],
  remoteDeviceIds: new Map<string, string>(),
  openPluginUiView: vi.fn(async (..._args: unknown[]) => undefined),
  resolveFileOpenerPreview: vi.fn(async () => null as unknown),
}));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  readInstalledGhostsSnapshot: () => mocks.ghosts,
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: (sessionId: string) => mocks.remoteDeviceIds.get(sessionId),
}));
vi.mock('../openPluginUiView', () => ({
  openPluginUiView: mocks.openPluginUiView,
}));

import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  shouldOpenTextLightboxForOrigin,
  tryOpenSharedPluginFilePreview,
} from '@/lib/filePreview';
import {
  applyPoppedOutPluginFilePreview,
  findPluginFilePreviewCandidates,
  revalidateQueuedPluginFilePreviewCommand,
  tryOpenLocalFileInPluginSidebar,
} from '../openPluginFilePreview';
import {
  __testing as ephemeralInputTesting,
  applyPluginFileOpenerPreferenceChange,
  readEphemeralPluginFilePreviewPayload,
  readEphemeralPluginResourceInput,
  setEphemeralPluginResourceInput,
  taskPluginResourceKey,
} from '../ephemeralPluginResourceInput';

function makeGhost(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    namespace: 'local',
    approval: { state: 'approved', revision: 'rev-1' },
    approvedFileOpenerExtensions: ['.docx'],
    approvedFileOpenerView: 'studio',
    manifest: {
      id: 'doc-editor',
      name: 'Doc Editor',
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
      fileOpener: { extensions: ['.docx'], view: 'studio' },
      mcpApps: {
        ui: { resources: [{ uri: 'ui://doc-editor/v1', file: 'ui/index.html' }], tools: {} },
        host: {
          views: [{ id: 'studio', title: 'Editor', resourceUri: 'ui://doc-editor/v1', scope: 'task' }],
        },
      },
    },
    ...overrides,
  };
}

function makeMainResolution(overrides: Record<string, unknown> = {}) {
  return {
    filePath: '/repo/docs/report.docx',
    ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
    candidates: [
      {
        instanceId: '_ns__local__doc-editor',
        viewId: 'studio',
        scope: 'task' as const,
        approvalToken: 'approved:rev-1',
      },
    ],
    ...overrides,
  };
}

describe('openPluginFilePreview', () => {
  beforeEach(() => {
    dataOwnerTesting.reset();
    ephemeralInputTesting.reset();
    setDataOwnerGeneration('owner-1', 1);
    mocks.ghosts = [];
    mocks.remoteDeviceIds.clear();
    mocks.openPluginUiView.mockReset();
    mocks.openPluginUiView.mockResolvedValue(undefined);
    mocks.resolveFileOpenerPreview.mockReset();
    mocks.resolveFileOpenerPreview.mockResolvedValue(makeMainResolution());
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        electronAPI: {
          ghosts: { resolveFileOpenerPreview: mocks.resolveFileOpenerPreview },
        },
      },
    });
  });

  afterEach(() => {
    dataOwnerTesting.reset();
  });

  it('opens matching confirmed-local files using the Main-validated realpath in the approved plugin sidebar view', async () => {
    mocks.ghosts = [makeGhost()];
    mocks.resolveFileOpenerPreview.mockResolvedValueOnce(
      makeMainResolution({ filePath: '/repo/real/report.docx' }),
    );
    const handled = await tryOpenLocalFileInPluginSidebar({
      filePath: '/repo/docs/symlink.docx',
      sessionId: 'sess-1',
      workingDir: '/repo',
      origin: { kind: 'local' },
      localConfirmed: true,
    });
    expect(handled).toBe(true);
    expect(mocks.resolveFileOpenerPreview).toHaveBeenCalledWith('/repo/docs/symlink.docx', {
      hasSessionId: true,
    });
    expect(mocks.openPluginUiView).toHaveBeenCalledWith(
      '_ns__local__doc-editor',
      'studio',
      'sess-1',
      { path: 'real/report.docx', filePath: '/repo/real/report.docx' },
      '/repo',
      expect.objectContaining({
        fileOpenerAuth: {
          filePath: '/repo/real/report.docx',
          workingDir: '/repo',
          ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
          approvalToken: 'approved:rev-1',
        },
        isCancelled: expect.any(Function),
        revalidateFileOpener: expect.any(Function),
      }),
    );
  });

  it('routes shared shouldOpenTextLightboxForOrigin callers (e.g. GeneratedFilesCard) through the plugin opener', async () => {
    mocks.ghosts = [makeGhost()];
    const shouldFallback = await shouldOpenTextLightboxForOrigin(
      { origin: { kind: 'local' }, workingDir: '/repo', sessionId: 'sess-1', localConfirmed: true },
      '/repo/docs/report.docx',
    );
    expect(shouldFallback).toBe(false);
    expect(mocks.openPluginUiView).toHaveBeenCalledOnce();

    mocks.openPluginUiView.mockClear();
    const skipped = await shouldOpenTextLightboxForOrigin(
      { origin: { kind: 'local' }, workingDir: '/repo', sessionId: 'sess-1', localConfirmed: true },
      '/repo/docs/report.docx',
      { skipPluginOpener: true },
    );
    expect(skipped).toBe(true);
    expect(mocks.openPluginUiView).not.toHaveBeenCalled();
  });

  it('fails closed when Main rejects the path (blocked/cache/disabled) or when the Main guard IPC is absent', async () => {
    mocks.ghosts = [makeGhost()];
    mocks.resolveFileOpenerPreview.mockResolvedValueOnce(null);
    expect(
      await tryOpenLocalFileInPluginSidebar({
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
        localConfirmed: true,
      }),
    ).toBe(false);
    expect(mocks.openPluginUiView).not.toHaveBeenCalled();

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { electronAPI: { ghosts: {} } },
    });
    expect(
      await tryOpenLocalFileInPluginSidebar({
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
        localConfirmed: true,
      }),
    ).toBe(false);
    expect(mocks.openPluginUiView).not.toHaveBeenCalled();
  });

  it('ignores unconfirmed local ownership, remote files, unapproved extensions, disabled plugins, and missing task session', () => {
    mocks.ghosts = [makeGhost()];
    expect(
      findPluginFilePreviewCandidates({
        filePath: '/remote-repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/remote-repo',
        origin: { kind: 'local' },
        localConfirmed: false,
      }),
    ).toEqual([]);
    expect(
      findPluginFilePreviewCandidates({
        filePath: '/remote-repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/remote-repo',
        origin: { kind: 'local' },
      }),
    ).toEqual([]);
    expect(
      findPluginFilePreviewCandidates({
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'ssh', remoteHostId: 'host-1' } as never,
        localConfirmed: true,
      }),
    ).toEqual([]);
    expect(
      findPluginFilePreviewCandidates({
        filePath: '/repo/docs/report.pdf',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
        localConfirmed: true,
      }),
    ).toEqual([]);
    expect(
      findPluginFilePreviewCandidates({
        filePath: '/repo/docs/report.docx',
        sessionId: null,
        workingDir: '/repo',
        origin: { kind: 'local' },
        localConfirmed: true,
      }),
    ).toEqual([]);

    mocks.ghosts = [makeGhost({ enabled: false })];
    expect(
      findPluginFilePreviewCandidates({
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
        localConfirmed: true,
      }),
    ).toEqual([]);
  });

  it('revalidates active owner and plugin approval/extension after the async Main check', async () => {
    mocks.ghosts = [makeGhost()];
    mocks.resolveFileOpenerPreview.mockImplementationOnce(async () => {
      setDataOwnerGeneration('owner-2', 2);
      return makeMainResolution();
    });
    expect(
      await tryOpenLocalFileInPluginSidebar({
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
        localConfirmed: true,
      }),
    ).toBe(false);
    expect(mocks.openPluginUiView).not.toHaveBeenCalled();

    setDataOwnerGeneration('owner-1', 1);
    mocks.ghosts = [makeGhost()];
    mocks.resolveFileOpenerPreview.mockImplementationOnce(async () => {
      mocks.ghosts = [
        makeGhost({
          approval: { state: 'approved', revision: 'rev-2' },
          approvedFileOpenerExtensions: ['.xlsx'],
        }),
      ];
      return makeMainResolution();
    });
    expect(
      await tryOpenLocalFileInPluginSidebar({
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
        localConfirmed: true,
      }),
    ).toBe(false);
    expect(mocks.openPluginUiView).not.toHaveBeenCalled();
  });

  it('aborts if session ownership turns remote while Main path resolution is pending', async () => {
    mocks.ghosts = [makeGhost()];
    mocks.resolveFileOpenerPreview.mockImplementationOnce(async () => {
      mocks.remoteDeviceIds.set('sess-1', 'dev-remote-1');
      return makeMainResolution();
    });
    const handled = await tryOpenLocalFileInPluginSidebar({
      filePath: '/repo/docs/report.docx',
      sessionId: 'sess-1',
      workingDir: '/repo',
      origin: { kind: 'local' },
      localConfirmed: true,
    });
    expect(handled).toBe(false);
    expect(mocks.openPluginUiView).not.toHaveBeenCalled();
  });

  it('falls back cleanly when opening the plugin view throws', async () => {
    mocks.ghosts = [makeGhost()];
    mocks.openPluginUiView.mockRejectedValueOnce(new Error('MCP_APP_HOST_NOT_READY'));
    const handled = await tryOpenLocalFileInPluginSidebar({
      filePath: '/repo/docs/report.docx',
      sessionId: 'sess-1',
      workingDir: '/repo',
      origin: { kind: 'local' },
      localConfirmed: true,
    });
    expect(handled).toBe(false);
  });

  it('aborts opening the sidebar view when superseded while Main path resolution is pending', async () => {
    mocks.ghosts = [makeGhost()];
    let cancelled = false;
    mocks.resolveFileOpenerPreview.mockImplementationOnce(async () => {
      cancelled = true;
      return makeMainResolution();
    });
    const handled = await tryOpenLocalFileInPluginSidebar(
      {
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
        localConfirmed: true,
      },
      { isCancelled: () => cancelled },
    );
    expect(handled).toBe(false);
    expect(mocks.openPluginUiView).not.toHaveBeenCalled();
  });

  it('skips task-scoped fileOpener.view when the session sidebar bucket is unreachable (e.g. embedded worker stream)', async () => {
    mocks.ghosts = [makeGhost()];
    const handled = await tryOpenLocalFileInPluginSidebar({
      filePath: '/repo/docs/report.docx',
      sessionId: 'worker-sess-1',
      workingDir: '/repo',
      origin: { kind: 'local' },
      localConfirmed: true,
      taskSidebarReachable: false,
    });
    expect(handled).toBe(false);
    expect(mocks.resolveFileOpenerPreview).not.toHaveBeenCalled();
    expect(mocks.openPluginUiView).not.toHaveBeenCalled();
  });

  it('cancels superseded shouldOpenTextLightboxForOrigin requests so stale clicks never open a plugin view or native lightbox', async () => {
    mocks.ghosts = [makeGhost()];
    let resolveFirst!: (value: unknown) => void;
    const firstPending = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    mocks.resolveFileOpenerPreview
      .mockImplementationOnce(() => firstPending)
      .mockResolvedValueOnce(makeMainResolution({ filePath: '/repo/docs/second.docx' }));

    const ctx = {
      origin: { kind: 'local' as const },
      workingDir: '/repo',
      sessionId: 'sess-1',
      localConfirmed: true,
    };
    const firstCall = shouldOpenTextLightboxForOrigin(ctx, '/repo/docs/first.docx');
    await Promise.resolve();
    const secondCall = shouldOpenTextLightboxForOrigin(ctx, '/repo/docs/second.docx');

    expect(await secondCall).toBe(false);
    expect(mocks.openPluginUiView).toHaveBeenCalledTimes(1);
    expect(mocks.openPluginUiView).toHaveBeenCalledWith(
      '_ns__local__doc-editor',
      'studio',
      'sess-1',
      { path: 'docs/second.docx', filePath: '/repo/docs/second.docx' },
      '/repo',
      expect.objectContaining({
        fileOpenerAuth: expect.objectContaining({ filePath: '/repo/docs/second.docx' }),
      }),
    );

    resolveFirst(makeMainResolution({ filePath: '/repo/docs/first.docx' }));
    expect(await firstCall).toBe(false);
    expect(mocks.openPluginUiView).toHaveBeenCalledTimes(1);
  });

  it('revalidates queued file-opener commands at delivery and drops stale toggle, owner, approval, or path changes', async () => {
    mocks.ghosts = [makeGhost()];
    const auth = {
      filePath: '/repo/docs/report.docx',
      workingDir: '/repo',
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      approvalToken: 'approved:rev-1',
    };

    expect(
      await revalidateQueuedPluginFilePreviewCommand({
        instanceId: '_ns__local__doc-editor',
        resourceViewId: 'studio',
        scope: 'task',
        sessionId: 'sess-1',
        fileOpenerAuth: auth,
        resourceInput: { path: 'docs/report.docx', filePath: '/repo/docs/report.docx' },
      }),
    ).toEqual({ path: 'docs/report.docx', filePath: '/repo/docs/report.docx' });

    mocks.resolveFileOpenerPreview.mockClear();
    expect(
      await revalidateQueuedPluginFilePreviewCommand({
        instanceId: '_ns__local__doc-editor',
        resourceViewId: 'studio',
        scope: 'task',
        sessionId: 'sess-1',
        fileOpenerAuth: auth,
        resourceInput: { path: '/etc/passwd', filePath: '/etc/passwd' },
      }),
    ).toBeNull();
    expect(
      await revalidateQueuedPluginFilePreviewCommand({
        instanceId: '_ns__local__doc-editor',
        resourceViewId: 'studio',
        scope: 'task',
        sessionId: 'sess-1',
        fileOpenerAuth: auth,
        resourceInput: { path: '/etc/passwd', filePath: '/repo/docs/report.docx' },
      }),
    ).toBeNull();
    expect(
      await revalidateQueuedPluginFilePreviewCommand({
        instanceId: '_ns__local__doc-editor',
        resourceViewId: 'studio',
        scope: 'task',
        sessionId: 'sess-1',
        fileOpenerAuth: auth,
        resourceInput: { path: 'docs/report.docx', filePath: '/repo/docs/report.docx', extra: true },
      }),
    ).toBeNull();
    expect(mocks.resolveFileOpenerPreview).not.toHaveBeenCalled();

    mocks.resolveFileOpenerPreview.mockResolvedValueOnce(null);
    expect(
      await revalidateQueuedPluginFilePreviewCommand({
        instanceId: '_ns__local__doc-editor',
        resourceViewId: 'studio',
        scope: 'task',
        sessionId: 'sess-1',
        fileOpenerAuth: auth,
      }),
    ).toBeNull();

    mocks.resolveFileOpenerPreview.mockResolvedValueOnce(
      makeMainResolution({ filePath: '/repo/docs/different.docx' }),
    );
    expect(
      await revalidateQueuedPluginFilePreviewCommand({
        instanceId: '_ns__local__doc-editor',
        resourceViewId: 'studio',
        scope: 'task',
        sessionId: 'sess-1',
        fileOpenerAuth: auth,
      }),
    ).toBeNull();

    mocks.ghosts = [makeGhost({ approval: { state: 'approved', revision: 'rev-2' } })];
    expect(
      await revalidateQueuedPluginFilePreviewCommand({
        instanceId: '_ns__local__doc-editor',
        resourceViewId: 'studio',
        scope: 'task',
        sessionId: 'sess-1',
        fileOpenerAuth: auth,
      }),
    ).toBeNull();

    mocks.ghosts = [makeGhost()];
    setDataOwnerGeneration('owner-2', 2);
    expect(
      await revalidateQueuedPluginFilePreviewCommand({
        instanceId: '_ns__local__doc-editor',
        resourceViewId: 'studio',
        scope: 'task',
        sessionId: 'sess-1',
        fileOpenerAuth: auth,
      }),
    ).toBeNull();
  });

  it('revalidates popped-out tab file previews in the receiving window and ignores stale or unauthorized payloads', async () => {
    ephemeralInputTesting.reset();
    const ghost = makeGhost();
    mocks.ghosts = [ghost];
    const payload = {
      instanceId: '_ns__local__doc-editor',
      resourceViewId: 'studio',
      scope: 'task' as const,
      resourceInput: { path: 'docs/report.docx', filePath: '/repo/docs/report.docx' },
      fileOpenerAuth: {
        filePath: '/repo/docs/report.docx',
        workingDir: '/repo',
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
        approvalToken: 'approved:rev-1',
      },
    };

    expect(
      await applyPoppedOutPluginFilePreview({
        tabId: 'tab-1',
        sessionId: null,
        payload,
      }),
    ).toBe(false);
    expect(mocks.resolveFileOpenerPreview).not.toHaveBeenCalled();

    expect(
      await applyPoppedOutPluginFilePreview({
        tabId: 'tab-1',
        sessionId: 'sess-1',
        payload,
      }),
    ).toBe(true);
    expect(
      readEphemeralPluginResourceInput(
        taskPluginResourceKey('sess-1', '_ns__local__doc-editor', 'studio'),
        ghost as never,
      ),
    ).toEqual(payload.resourceInput);

    expect(
      await applyPoppedOutPluginFilePreview({
        tabId: 'tab-1',
        sessionId: 'sess-1',
        payload: {
          ...payload,
          resourceInput: { path: '/etc/shadow', filePath: '/etc/shadow' },
        },
      }),
    ).toBe(false);
    expect(
      readEphemeralPluginResourceInput(
        taskPluginResourceKey('sess-1', '_ns__local__doc-editor', 'studio'),
        ghost as never,
      ),
    ).toBeUndefined();

    let resolveSlow!: (value: unknown) => void;
    mocks.resolveFileOpenerPreview
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSlow = resolve; }))
      .mockResolvedValueOnce(makeMainResolution({ filePath: '/repo/docs/newer.docx' }));

    const olderPayload = {
      ...payload,
      resourceInput: { path: 'docs/older.docx', filePath: '/repo/docs/older.docx' },
      fileOpenerAuth: { ...payload.fileOpenerAuth, filePath: '/repo/docs/older.docx' },
    };
    const newerPayload = {
      ...payload,
      resourceInput: { path: 'docs/newer.docx', filePath: '/repo/docs/newer.docx' },
      fileOpenerAuth: { ...payload.fileOpenerAuth, filePath: '/repo/docs/newer.docx' },
    };
    const olderPromise = applyPoppedOutPluginFilePreview({
      tabId: 'tab-1',
      sessionId: 'sess-1',
      payload: olderPayload,
    });
    const newerPromise = applyPoppedOutPluginFilePreview({
      tabId: 'tab-1',
      sessionId: 'sess-1',
      payload: newerPayload,
    });
    expect(await newerPromise).toBe(true);
    resolveSlow(makeMainResolution({ filePath: '/repo/docs/older.docx' }));
    expect(await olderPromise).toBe(false);
    expect(
      readEphemeralPluginResourceInput(
        taskPluginResourceKey('sess-1', '_ns__local__doc-editor', 'studio'),
        ghost as never,
      ),
    ).toEqual(newerPayload.resourceInput);
  });

  it('propagates cancellation into openPluginUiView and aborts stale opens superseded while awaiting sidebar handoff', async () => {
    mocks.ghosts = [makeGhost()];
    let cancelled = false;
    let observedBeforeCancel: boolean | undefined;
    let observedAfterCancel: boolean | undefined;
    let releaseOpen!: () => void;
    const openPending = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    mocks.openPluginUiView.mockImplementationOnce(async (...args: unknown[]) => {
      const opts = args[5] as { isCancelled?: () => boolean } | undefined;
      observedBeforeCancel = opts?.isCancelled?.();
      await openPending;
      observedAfterCancel = opts?.isCancelled?.();
    });

    const promise = tryOpenLocalFileInPluginSidebar(
      {
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
        localConfirmed: true,
      },
      { isCancelled: () => cancelled },
    );

    await vi.waitFor(() => expect(mocks.openPluginUiView).toHaveBeenCalledOnce());
    expect(observedBeforeCancel).toBe(false);
    cancelled = true;
    releaseOpen();

    expect(await promise).toBe(false);
    expect(observedAfterCancel).toBe(true);
  });

  it('ignores historical plugins whose fileOpener.view is not explicitly approved in receipt', () => {
    const legacy = makeGhost({ approvedFileOpenerView: undefined });
    const mismatched = makeGhost({ approvedFileOpenerView: 'other-view' });
    expect(
      findPluginFilePreviewCandidates(
        {
          filePath: '/repo/docs/report.docx',
          sessionId: 'sess-1',
          workingDir: '/repo',
          origin: { kind: 'local' },
          localConfirmed: true,
        },
        [legacy, mismatched] as never,
      ),
    ).toEqual([]);
  });

  it('revokes popped-out ephemeral inputs across windows via onFileOpenerChanged push and blocks stale pref revisions', async () => {
    type PushHandler = (
      payload: { instanceId: string; enabled: boolean; revision: number },
      ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number },
    ) => void;
    const pushRef: { current: PushHandler | null } = { current: null };
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      ghosts: {
        resolveFileOpenerPreview: mocks.resolveFileOpenerPreview,
        onFileOpenerChanged: (cb: PushHandler) => {
          pushRef.current = cb;
          return () => { pushRef.current = null; };
        },
      },
    };
    const ghost = makeGhost();
    const key = taskPluginResourceKey('sess-1', '_ns__local__doc-editor', 'studio');
    setEphemeralPluginResourceInput(
      key,
      '_ns__local__doc-editor',
      { path: 'docs/report.docx', filePath: '/repo/docs/report.docx' },
      'approved:rev-1',
      {
        filePath: '/repo/docs/report.docx',
        workingDir: '/repo',
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
        approvalToken: 'approved:rev-1',
        prefRevision: 2,
      },
    );
    expect(readEphemeralPluginResourceInput(key, ghost as never)).toEqual({
      path: 'docs/report.docx',
      filePath: '/repo/docs/report.docx',
    });

    pushRef.current?.(
      { instanceId: '_ns__local__doc-editor', enabled: false, revision: 3 },
      { dataOwnerId: 'other-owner', ownerGeneration: 99 },
    );
    expect(readEphemeralPluginResourceInput(key, ghost as never)).toBeDefined();

    pushRef.current?.(
      { instanceId: '_ns__local__doc-editor', enabled: false, revision: 3 },
      { dataOwnerId: 'owner-1', ownerGeneration: 1 },
    );
    expect(readEphemeralPluginResourceInput(key, ghost as never)).toBeUndefined();
    expect(
      readEphemeralPluginFilePreviewPayload({
        sessionId: 'sess-1',
        instanceId: '_ns__local__doc-editor',
        resourceViewId: 'studio',
      }),
    ).toBeNull();

    applyPluginFileOpenerPreferenceChange(
      { instanceId: '_ns__local__doc-editor', enabled: true, revision: 4 },
      { dataOwnerId: 'owner-1', ownerGeneration: 1 },
    );
    setEphemeralPluginResourceInput(
      key,
      '_ns__local__doc-editor',
      { path: 'docs/report.docx', filePath: '/repo/docs/report.docx' },
      'approved:rev-1',
      {
        filePath: '/repo/docs/report.docx',
        workingDir: '/repo',
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
        approvalToken: 'approved:rev-1',
        prefRevision: 2,
      },
    );
    expect(readEphemeralPluginResourceInput(key, ghost as never)).toBeUndefined();
  });

  it('routes specialized extensions (.png, .glb, .html) to an approved plugin before native fallback unless bypassed', async () => {
    const mediaGhost = makeGhost({
      approvedFileOpenerExtensions: ['.png', '.glb', '.html'],
      manifest: {
        id: 'doc-editor',
        name: 'Doc Editor',
        node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
        fileOpener: { extensions: ['.png', '.glb', '.html'], view: 'studio' },
        mcpApps: {
          ui: { resources: [{ uri: 'ui://doc-editor/v1', file: 'ui/index.html' }], tools: {} },
          host: {
            views: [{ id: 'studio', title: 'Editor', resourceUri: 'ui://doc-editor/v1', scope: 'task' }],
          },
        },
      },
    });
    mocks.ghosts = [mediaGhost];
    const ctx = {
      origin: { kind: 'local' as const },
      workingDir: '/repo',
      sessionId: 'sess-1',
      localConfirmed: true,
    };

    for (const filePath of ['/repo/assets/hero.png', '/repo/models/car.glb', '/repo/index.html']) {
      mocks.resolveFileOpenerPreview.mockResolvedValueOnce(makeMainResolution({ filePath }));
      expect(await tryOpenSharedPluginFilePreview(ctx, filePath)).toBe('handled');
    }

    expect(await tryOpenSharedPluginFilePreview(ctx, '/repo/index.html', { skipPluginOpener: true })).toBe('fallback');
  });

  it('waits for cold-window dataOwnerGeneration hydration before revalidating an initial popped-out handoff', async () => {
    dataOwnerTesting.reset();
    const ghost = makeGhost();
    mocks.ghosts = [ghost];
    mocks.resolveFileOpenerPreview.mockResolvedValue(
      makeMainResolution({
        ownerStamp: { dataOwnerId: 'owner-2', ownerGeneration: 3 },
      }),
    );
    const payload = {
      instanceId: '_ns__local__doc-editor',
      resourceViewId: 'studio',
      scope: 'task' as const,
      resourceInput: { path: 'docs/report.docx', filePath: '/repo/docs/report.docx' },
      fileOpenerAuth: {
        filePath: '/repo/docs/report.docx',
        workingDir: '/repo',
        ownerStamp: { dataOwnerId: 'owner-2', ownerGeneration: 3 },
        approvalToken: 'approved:rev-1',
      },
    };

    const pending = applyPoppedOutPluginFilePreview({
      tabId: 'cold-tab-1',
      sessionId: 'sess-1',
      payload,
    });
    await Promise.resolve();
    expect(mocks.resolveFileOpenerPreview).not.toHaveBeenCalled();

    setDataOwnerGeneration('owner-2', 3, { hydrated: true });
    expect(await pending).toBe(true);
    expect(mocks.resolveFileOpenerPreview).toHaveBeenCalledTimes(1);
    expect(
      readEphemeralPluginResourceInput(
        taskPluginResourceKey('sess-1', '_ns__local__doc-editor', 'studio'),
        ghost as never,
      ),
    ).toEqual(payload.resourceInput);

    dataOwnerTesting.reset();
    const wrongOwnerPending = applyPoppedOutPluginFilePreview({
      tabId: 'cold-tab-2',
      sessionId: 'sess-1',
      payload,
    });
    setDataOwnerGeneration('owner-other', 9, { hydrated: true });
    expect(await wrongOwnerPending).toBe(false);

    dataOwnerTesting.reset();
    const abortController = new AbortController();
    const abortedPending = applyPoppedOutPluginFilePreview({
      tabId: 'cold-tab-3',
      sessionId: 'sess-1',
      payload,
      signal: abortController.signal,
    });
    abortController.abort();
    expect(await abortedPending).toBe(false);
  });

  it('scopes prefRevision to the Host runtime prefEpoch so reconnecting to a restarted Host accepts revision 0', async () => {
    const ghost = makeGhost();
    mocks.ghosts = [ghost];
    const key = taskPluginResourceKey('sess-1', '_ns__local__doc-editor', 'studio');

    applyPluginFileOpenerPreferenceChange(
      { instanceId: '_ns__local__doc-editor', enabled: false, revision: 1, epoch: 'host-epoch-1' },
      { dataOwnerId: 'owner-1', ownerGeneration: 1 },
    );
    applyPluginFileOpenerPreferenceChange(
      { instanceId: '_ns__local__doc-editor', enabled: true, revision: 2, epoch: 'host-epoch-1' },
      { dataOwnerId: 'owner-1', ownerGeneration: 1 },
    );

    setEphemeralPluginResourceInput(
      key,
      '_ns__local__doc-editor',
      { path: 'docs/stale.docx', filePath: '/repo/docs/stale.docx' },
      'approved:rev-1',
      {
        filePath: '/repo/docs/stale.docx',
        workingDir: '/repo',
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
        approvalToken: 'approved:rev-1',
        prefRevision: 1,
        prefEpoch: 'host-epoch-1',
      },
    );
    expect(readEphemeralPluginResourceInput(key, ghost as never)).toBeUndefined();

    setEphemeralPluginResourceInput(
      key,
      '_ns__local__doc-editor',
      { path: 'docs/file-a.docx', filePath: '/repo/docs/file-a.docx' },
      'approved:rev-1',
      {
        filePath: '/repo/docs/file-a.docx',
        workingDir: '/repo',
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
        approvalToken: 'approved:rev-1',
        prefRevision: 2,
        prefEpoch: 'host-epoch-1',
      },
    );
    expect(readEphemeralPluginResourceInput(key, ghost as never)).toEqual({
      path: 'docs/file-a.docx',
      filePath: '/repo/docs/file-a.docx',
    });

    setEphemeralPluginResourceInput(
      key,
      '_ns__local__doc-editor',
      { path: 'docs/file-b.docx', filePath: '/repo/docs/file-b.docx' },
      'approved:rev-1',
      {
        filePath: '/repo/docs/file-b.docx',
        workingDir: '/repo',
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
        approvalToken: 'approved:rev-1',
        prefRevision: 0,
        prefEpoch: 'host-epoch-2',
      },
    );
    expect(readEphemeralPluginResourceInput(key, ghost as never)).toEqual({
      path: 'docs/file-b.docx',
      filePath: '/repo/docs/file-b.docx',
    });

    applyPluginFileOpenerPreferenceChange(
      { instanceId: '_ns__local__doc-editor', enabled: false, revision: 9, epoch: 'host-epoch-1' },
      { dataOwnerId: 'owner-1', ownerGeneration: 1 },
    );
    expect(readEphemeralPluginResourceInput(key, ghost as never)).toEqual({
      path: 'docs/file-b.docx',
      filePath: '/repo/docs/file-b.docx',
    });

    mocks.resolveFileOpenerPreview.mockResolvedValueOnce({
      ...makeMainResolution({ filePath: '/repo/docs/file-b.docx' }),
      prefRevision: 0,
      prefEpoch: 'host-epoch-3',
    });
    expect(
      await applyPoppedOutPluginFilePreview({
        tabId: 'restarted-host-tab',
        sessionId: 'sess-1',
        payload: {
          instanceId: '_ns__local__doc-editor',
          resourceViewId: 'studio',
          scope: 'task',
          resourceInput: { path: 'docs/file-b.docx', filePath: '/repo/docs/file-b.docx' },
          fileOpenerAuth: {
            filePath: '/repo/docs/file-b.docx',
            workingDir: '/repo',
            ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
            approvalToken: 'approved:rev-1',
            prefRevision: 2,
            prefEpoch: 'host-epoch-2',
          },
        },
      }),
    ).toBe(true);
  });
});
