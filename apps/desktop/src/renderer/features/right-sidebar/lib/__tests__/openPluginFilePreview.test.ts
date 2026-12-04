import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ghosts: [] as unknown[],
  openPluginUiView: vi.fn(async () => undefined),
  fileOpener: vi.fn(async () => ({ declared: true, enabled: true })),
}));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  readInstalledGhostsSnapshot: () => mocks.ghosts,
}));
vi.mock('../openPluginUiView', () => ({
  openPluginUiView: mocks.openPluginUiView,
}));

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

describe('openPluginFilePreview', () => {
  beforeEach(() => {
    mocks.ghosts = [];
    mocks.openPluginUiView.mockReset();
    mocks.openPluginUiView.mockResolvedValue(undefined);
    mocks.fileOpener.mockReset();
    mocks.fileOpener.mockResolvedValue({ declared: true, enabled: true });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { electronAPI: { ghosts: { fileOpener: mocks.fileOpener } } },
    });
  });

  it('opens matching local files directly in the approved plugin sidebar view', async () => {
    mocks.ghosts = [makeGhost()];
    const handled = await tryOpenLocalFileInPluginSidebar({
      filePath: '/repo/docs/report.docx',
      sessionId: 'sess-1',
      workingDir: '/repo',
      origin: { kind: 'local' },
    });
    expect(handled).toBe(true);
    expect(mocks.openPluginUiView).toHaveBeenCalledWith(
      '_ns__local__doc-editor',
      'studio',
      'sess-1',
      { path: 'docs/report.docx', filePath: '/repo/docs/report.docx' },
      '/repo',
    );
  });

  it('skips when the user disabled fileOpener in plugin settings', async () => {
    mocks.ghosts = [makeGhost()];
    mocks.fileOpener.mockResolvedValueOnce({ declared: true, enabled: false });
    const handled = await tryOpenLocalFileInPluginSidebar({
      filePath: '/repo/docs/report.docx',
      sessionId: 'sess-1',
      workingDir: '/repo',
      origin: { kind: 'local' },
    });
    expect(handled).toBe(false);
    expect(mocks.openPluginUiView).not.toHaveBeenCalled();
  });

  it('ignores remote files, unapproved extensions, disabled plugins, and missing task session', () => {
    mocks.ghosts = [makeGhost()];
    expect(
      findPluginFilePreviewCandidates({
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'ssh', remoteHostId: 'host-1' } as never,
      }),
    ).toEqual([]);
    expect(
      findPluginFilePreviewCandidates({
        filePath: '/repo/docs/report.pdf',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
      }),
    ).toEqual([]);
    expect(
      findPluginFilePreviewCandidates({
        filePath: '/repo/docs/report.docx',
        sessionId: null,
        workingDir: '/repo',
        origin: { kind: 'local' },
      }),
    ).toEqual([]);

    mocks.ghosts = [makeGhost({ enabled: false })];
    expect(
      findPluginFilePreviewCandidates({
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
      }),
    ).toEqual([]);
  });

  it('falls back cleanly when opening the plugin view throws', async () => {
    mocks.ghosts = [makeGhost()];
    mocks.openPluginUiView.mockRejectedValueOnce(new Error('MCP_APP_HOST_NOT_READY'));
    const handled = await tryOpenLocalFileInPluginSidebar({
      filePath: '/repo/docs/report.docx',
      sessionId: 'sess-1',
      workingDir: '/repo',
      origin: { kind: 'local' },
    });
    expect(handled).toBe(false);
  });

  it('aborts opening the sidebar view when superseded while checking fileOpener preference', async () => {
    mocks.ghosts = [makeGhost()];
    let cancelled = false;
    mocks.fileOpener.mockImplementationOnce(async () => {
      cancelled = true;
      return { declared: true, enabled: true };
    });
    const handled = await tryOpenLocalFileInPluginSidebar(
      {
        filePath: '/repo/docs/report.docx',
        sessionId: 'sess-1',
        workingDir: '/repo',
        origin: { kind: 'local' },
      },
      { isCancelled: () => cancelled },
    );
    expect(handled).toBe(false);
    expect(mocks.openPluginUiView).not.toHaveBeenCalled();
  });
});
