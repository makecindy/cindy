import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ghosts: [] as unknown[],
  remoteDeviceIds: new Map<string, string>(),
  openPluginUiView: vi.fn(async () => undefined),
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
import { shouldOpenTextLightboxForOrigin } from '@/lib/filePreview';
import {
  findPluginFilePreviewCandidates,
  tryOpenLocalFileInPluginSidebar,
} from '../openPluginFilePreview';

function makeGhost(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    namespace: 'local',
    approval: { state: 'approved', revision: 'rev-1' },
    approvedFileOpenerExtensions: ['.docx'],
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
    // Origin-injection race: origin is transiently local while localConfirmed is false/undefined.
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
    // 1. Account/owner changes while the Main IPC is pending.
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

    // 2. Plugin at the same instanceId is replaced with a newer approval revision covering only .xlsx.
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
});
