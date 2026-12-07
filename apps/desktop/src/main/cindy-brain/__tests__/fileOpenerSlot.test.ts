/*
 * 测试价值
 * - 生产入口与可观察结果：GhostFileOpenerSlot.open / handleResult。用户「用默认应用打开」时，
 *   文件是交给插件（handled）还是回落系统默认应用（未处理的各原因），以及发给插件的 open-file 事件。
 * - 规则依据：plugin-security-and-authoring.md §1.2 fileOpener、§2「身份由主机反查而非信任自报」；
 *   插件不可用时不能让文件打不开（回落默认应用）。
 * - 现有覆盖缺口：新能力。
 * - 最小失败输入：别的插件冒名回执；插件不回执；用户关掉了开关；插件没声明 node。
 * - tier：unit（注入假插件列表、运行时与投递，假时钟；无真实进程）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost';
import {
  GHOST_FILE_OPEN_TIMEOUT_MS,
  GhostFileOpenerSlot,
  resolvePluginSidebarFilePreview,
  type GhostFileOpenerDeps,
  type PluginSidebarFilePreviewDeps,
} from '../fileOpenerSlot';

const FILE = 'C:\\work\\季度报告.docx';

function plugin(id: string, opts: { enabled?: boolean; node?: boolean; extensions?: string[]; approved?: boolean } = {}): InstalledGhost {
  return {
    enabled: opts.enabled ?? true,
    approval: { state: 'approved' },
    approvedFileOpenerExtensions: opts.approved === false ? undefined : opts.extensions ?? ['.docx'],
    manifest: {
      id,
      name: `Plugin ${id}`,
      ...(opts.node === false ? {} : { node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' } }),
      fileOpener: { extensions: opts.extensions ?? ['.docx'] },
    },
  } as unknown as InstalledGhost;
}

function setup(ghosts: InstalledGhost[], overrides: Partial<GhostFileOpenerDeps> = {}) {
  const sent: Array<{ instanceId: string; payload: Record<string, unknown> }> = [];
  const deps: GhostFileOpenerDeps = {
    listGhosts: () => ghosts,
    instanceId: (ghost) => ghost.manifest.id,
    isEnabledByUser: () => true,
    isRunning: () => true,
    isCurrent: () => true,
    wake: vi.fn(async () => undefined),
    send: (instanceId, payload) => {
      sent.push({ instanceId, payload: payload as Record<string, unknown> });
      return true;
    },
    now: () => 1_000,
    newRequestId: () => 'req-1',
    log: { warn: vi.fn() },
    ...overrides,
  };
  return { slot: new GhostFileOpenerSlot(deps), deps, sent };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('GhostFileOpenerSlot', () => {
  it('does not deliver an open request that loses its account during startup', async () => {
    let current = true;
    const send = vi.fn(() => true);
    const { slot } = setup([plugin('office')], {
      isRunning: () => false,
      wake: async () => { current = false; },
      send,
    });
    await expect(slot.open(FILE, () => current)).resolves.toEqual({
      handled: false, reason: 'unavailable',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('hands the file to the first eligible plugin, waking it, and reports handled on its ok reply', async () => {
    const { slot, deps, sent } = setup(
      [plugin('off'), plugin('pdf', { extensions: ['.pdf'] }), plugin('office'), plugin('later')],
      { isEnabledByUser: (id) => id !== 'off', isRunning: () => false },
    );
    const pending = slot.open(FILE, () => true);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(deps.wake).toHaveBeenCalledTimes(1);
    expect(sent[0]).toEqual({
      instanceId: 'office',
      payload: {
        type: 'event', name: 'open-file', requestId: 'req-1', ts: 1_000,
        deadline: 1_000 + GHOST_FILE_OPEN_TIMEOUT_MS, data: { path: FILE },
      },
    });
    slot.handleResult('office', { type: 'file-open-result', requestId: 'req-1', ok: true });
    await expect(pending).resolves.toEqual({ handled: true, instanceId: 'office', name: 'Plugin office' });
  });

  it('ignores a reply from another plugin and falls back when the asked plugin never answers', async () => {
    vi.useFakeTimers();
    const { slot } = setup([plugin('office')]);
    const pending = slot.open(FILE, () => true);
    await vi.advanceTimersByTimeAsync(0);
    slot.handleResult('impostor', { requestId: 'req-1', ok: true });
    await vi.advanceTimersByTimeAsync(GHOST_FILE_OPEN_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ handled: false, reason: 'timeout' });
  });

  it.each([
    ['no plugin declares the extension', [plugin('pdf', { extensions: ['.pdf'] })], 'no-plugin'],
    ['the plugin is disabled', [plugin('office', { enabled: false })], 'no-plugin'],
    ['the plugin has no node worker', [plugin('office', { node: false })], 'no-plugin'],
    ['an older host stored the declaration without approving it', [plugin('office', { approved: false })], 'no-plugin'],
  ] as const)('does not offer the file when %s', async (_label, ghosts, reason) => {
    const { slot, sent } = setup([...ghosts]);
    await expect(slot.open(FILE, () => true)).resolves.toEqual({ handled: false, reason });
    expect(sent).toHaveLength(0);
  });

  it('drops the request if the approved plugin changes while it is starting', async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const { slot, sent } = setup([plugin('office')], {
      isRunning: () => false,
      wake: () => promise,
      isCurrent: () => false,
    });
    const pending = slot.open(FILE, () => true);
    expect(sent).toHaveLength(0);
    resolve();
    await expect(pending).resolves.toEqual({ handled: false, reason: 'unavailable' });
    expect(sent).toHaveLength(0);
  });

  it('falls back when the plugin declines or its logic page is offline', async () => {
    const declined = setup([plugin('office')]);
    const pending = declined.slot.open(FILE, () => true);
    await vi.waitFor(() => expect(declined.sent).toHaveLength(1));
    declined.slot.handleResult('office', { requestId: 'req-1', ok: false });
    await expect(pending).resolves.toEqual({ handled: false, reason: 'declined' });

    const offline = setup([plugin('office')], { send: () => false });
    await expect(offline.slot.open(FILE, () => true)).resolves.toEqual({ handled: false, reason: 'unavailable' });
  });
});

describe('resolvePluginSidebarFilePreview', () => {
  function sidebarPlugin(id: string, opts: {
    extensions?: string[];
    view?: string;
    approvedView?: string | null;
    scope?: 'global' | 'task';
    revision?: string;
  } = {}): InstalledGhost {
    const viewId = opts.view ?? 'studio';
    const approvedFileOpenerView =
      opts.approvedView === null ? undefined : (opts.approvedView ?? viewId);
    return {
      enabled: true,
      approval: { state: 'approved', revision: opts.revision ?? 'rev-1' },
      approvedFileOpenerExtensions: opts.extensions ?? ['.docx'],
      ...(approvedFileOpenerView !== undefined ? { approvedFileOpenerView } : {}),
      manifest: {
        id,
        name: `Plugin ${id}`,
        node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
        fileOpener: { extensions: opts.extensions ?? ['.docx'], view: viewId },
        mcpApps: {
          ui: { resources: [{ uri: `ui://${id}/v1`, file: 'ui/index.html' }], tools: {} },
          host: {
            views: [{ id: viewId, title: 'Studio', resourceUri: `ui://${id}/v1`, scope: opts.scope ?? 'task' }],
          },
        },
      },
    } as unknown as InstalledGhost;
  }

  function makeDeps(
    ghosts: InstalledGhost[],
    overrides: Partial<PluginSidebarFilePreviewDeps> = {},
  ): PluginSidebarFilePreviewDeps {
    return {
      listGhosts: () => ghosts,
      instanceId: (ghost) => ghost.manifest.id,
      isEnabledByUser: () => true,
      prefRevision: () => 4,
      ownerStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 3 }),
      isRequestCurrent: () => true,
      resolveTarget: (p) => p,
      isPathAllowed: () => true,
      resolveLocalOriginal: async (_input, target) => target,
      ...overrides,
    };
  }

  it('returns the Main-resolved realpath and approval-bound candidates for allowed local originals', async () => {
    const result = await resolvePluginSidebarFilePreview(
      '/repo/link.docx',
      true,
      makeDeps([sidebarPlugin('office', { revision: 'rev-7' })], {
        resolveLocalOriginal: async () => '/real/repo/report.docx',
      }),
    );
    expect(result).toEqual({
      filePath: '/real/repo/report.docx',
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 3 },
      prefRevision: 4,
      candidates: [
        { instanceId: 'office', viewId: 'studio', scope: 'task', approvalToken: 'approved:rev-7' },
      ],
    });
  });

  it('rejects historical manifests whose fileOpener.view was never explicitly approved in receipt', async () => {
    const unapprovedView = sidebarPlugin('legacy-office', { approvedView: null });
    const mismatchedView = sidebarPlugin('mismatched-office', { view: 'studio', approvedView: 'old-view' });
    expect(
      await resolvePluginSidebarFilePreview('/repo/report.docx', true, makeDeps([unapprovedView, mismatchedView])),
    ).toBeNull();
  });

  it('rejects blocked paths, cache copies, symlink extension mismatches, and stale owner sessions', async () => {
    const ghosts = [sidebarPlugin('office')];
    expect(
      await resolvePluginSidebarFilePreview('/etc/passwd.docx', true, makeDeps(ghosts, { isPathAllowed: () => false })),
    ).toBeNull();
    expect(
      await resolvePluginSidebarFilePreview('/cache/remote.docx', true, makeDeps(ghosts, { resolveLocalOriginal: async () => null })),
    ).toBeNull();
    // Symlink named .docx resolving to .txt must be matched against the realpath, not the link name.
    expect(
      await resolvePluginSidebarFilePreview('/repo/link.docx', true, makeDeps(ghosts, { resolveLocalOriginal: async () => '/repo/secret.txt' })),
    ).toBeNull();

    let current = true;
    expect(
      await resolvePluginSidebarFilePreview('/repo/report.docx', true, makeDeps(ghosts, {
        isRequestCurrent: () => current,
        resolveLocalOriginal: async (_i, target) => {
          current = false;
          return target;
        },
      })),
    ).toBeNull();
  });
});
