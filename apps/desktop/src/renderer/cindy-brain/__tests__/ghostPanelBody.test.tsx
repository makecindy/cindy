// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果:GhostWebviewBody(右侧栏插件页签 / 插件页面板共用的 webview 内核)
 *   的挂载与卸载;可观察的是真实 renderer logger 转给 main 的日志行(logToMain)——每次
 *   webview 创建、销毁各一条,销毁行带原因类别 unmount / reload / crash。
 * - Bug / 规则依据:makecindy/cindy#8080 SC5——全局页签被重建时 main.log 里要能看出为什么;
 *   日志只含插件实例 id、存活毫秒和原因,不含 URL 查询串(任务页带 session=<id>)与页面内容。
 * - 现有覆盖缺口:面板 webview 的创建 / 销毁此前不写任何日志。
 * - 最小失败输入:挂载带 query 的面板,再换入口 html、触发 render-process-gone、最后卸载。
 * - tier:unit(jsdom,webview 是普通未知元素,只在 electronAPI.logToMain 边界断言)。
 */

import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { GhostPanelGuestRegistry } from '../../../main/cindy-brain/ghostPanelGuestRegistry';
import type { GhostManifest, InstalledGhost } from '../../../shared/ghost';
import {
  GHOST_PANEL_SLOT_TOKEN_QUERY_PARAM,
  installedGhostStoragePart,
  stripGhostPanelSlotTokenFromUrl,
} from '../../../shared/pluginIdentity';
import { GhostWebviewBody } from '../ghostPanelBody';

const ghost = {
  manifest: { schemaVersion: 2, id: 'canvas', name: 'canvas', version: '1.0.0', kind: 'chip', entry: 'main.js' } as GhostManifest,
  dir: '/fake/canvas',
  enabled: true,
  approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
} as InstalledGhost;
const instanceId = installedGhostStoragePart(ghost);

let lines: Array<{ level: string; scope: string; message: string }>;

const webviewLogs = () =>
  lines
    .filter((line) => line.scope === 'GhostWebview')
    .map((line) => ({
      text: line.message.slice(0, line.message.indexOf(' {')),
      fields: JSON.parse(line.message.slice(line.message.indexOf(' {') + 1)) as Record<string, unknown>,
    }));

const body = (html: string) =>
  createElement(GhostWebviewBody, { ghost, html, query: 'session=secret-session-id' });

beforeEach(() => {
  lines = [];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    logToMain: (level: string, scope: string, message: string) => lines.push({ level, scope, message }),
  };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('GhostWebviewBody 创建 / 销毁日志', () => {
  it('writes one created and one destroyed line per webview, tagged with the close category', () => {
    const view = render(body('main-view.html'));
    expect(webviewLogs().map((entry) => entry.text)).toEqual(['webview created']);
    expect(webviewLogs()[0]?.fields).toEqual({ instanceId });

    // 入口页面变了 → effect 依赖变化,旧 webview 销毁后新建:reload。
    view.rerender(body('other-view.html'));
    // guest 进程崩溃 → 进入错误接管态,webview 销毁:crash。
    act(() => {
      const webview = view.container.querySelector('webview');
      webview?.dispatchEvent(new Event('render-process-gone'));
    });
    // 错误接管态里没有 webview,卸载不再写销毁行。
    view.unmount();

    const second = render(body('main-view.html'));
    second.unmount();

    const entries = webviewLogs();
    expect(entries.map((entry) => `${entry.text}${entry.fields.reason ? `:${entry.fields.reason}` : ''}`)).toEqual([
      'webview created',
      'webview destroyed:reload',
      'webview created',
      'webview destroyed:crash',
      'webview created',
      'webview destroyed:unmount',
    ]);
    for (const entry of entries) {
      expect(entry.fields.instanceId).toBe(instanceId);
      expect(Object.keys(entry.fields).sort()).toEqual(
        entry.text === 'webview created' ? ['instanceId'] : ['aliveMs', 'instanceId', 'reason'],
      );
      if (entry.text === 'webview destroyed') {
        expect(Number.isInteger(entry.fields.aliveMs) && (entry.fields.aliveMs as number) >= 0).toBe(true);
      }
    }
    // 查询串(任务页带的 session=<id>)与页面入口路径都不进日志。
    const raw = lines.map((line) => line.message).join('\n');
    expect(raw).not.toContain('secret-session-id');
    expect(raw).not.toContain('session=');
    expect(raw).not.toContain('.html');
  });
});

// 测试价值
// - 生产入口与可观察结果:GhostWebviewBody 挂接 ghosts.acquirePanelSlot / releasePanelSlot 单活许可;
//   可观察的是 acquire 完成前 DOM 中不创建 `<webview>`、卸载时先 webview.remove() 再调用 release、
//   同一插件实例的两个面板严格串行且永不并存、等待期卸载正确取消不泄漏许可。
// - Bug / 规则依据:makecindy/cindy#14942(同一插件实例只活一个 webview;拆窗/合窗与 #14822
//   前台恢复收起展开路径共享单活许可串行保护)。
// - 现有覆盖缺口:此前 GhostWebviewBody 同步直接创建 `<webview>`,无许可握手与取消测试。
// - 最小失败输入:挂起 acquirePanelSlot 后断言无 webview;双实例共享 GhostPanelGuestRegistry;
//   acquire 未完成时直接 unmount。
// - tier:unit(jsdom + 真实内存 GhostPanelGuestRegistry,无真实等待)。
describe('GhostWebviewBody 单活许可序列化', () => {
  it('waits for acquirePanelSlot before creating webview and removes webview before releasing on unmount', async () => {
    let resolveAcquire!: (value: { acquired: boolean; token: string | null }) => void;
    const acquirePanelSlot = vi.fn<
      (key: string, requestId?: string, scope?: string) => Promise<{ acquired: boolean; token: string | null }>
    >(
      () =>
        new Promise<{ acquired: boolean; token: string | null }>((resolve) => {
          resolveAcquire = resolve;
        }),
    );
    let webviewConnectedAtRelease: boolean | null = null;
    let mountedWebview: Element | null = null;
    const releasePanelSlot = vi.fn<
      (key: string, token: string, scope?: string) => Promise<{ released: boolean }>
    >(async () => {
      webviewConnectedAtRelease = mountedWebview ? mountedWebview.isConnected : null;
      return { released: true };
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      logToMain: (level: string, scope: string, message: string) => lines.push({ level, scope, message }),
      ghosts: { acquirePanelSlot, releasePanelSlot },
    };

    const view = render(body('main-view.html'));
    expect(acquirePanelSlot).toHaveBeenCalledOnce();
    expect(acquirePanelSlot.mock.calls[0]?.[0]).toBe(instanceId);
    expect(acquirePanelSlot.mock.calls[0]?.[2]).toBe('task:secret-session-id');
    // acquire 完成前绝不创建 <webview>。
    expect(view.container.querySelector('webview')).toBeNull();

    await act(async () => {
      resolveAcquire({ acquired: true, token: 'gp-1' });
    });
    mountedWebview = view.container.querySelector('webview');
    expect(mountedWebview).not.toBeNull();
    expect(mountedWebview?.isConnected).toBe(true);

    // 卸载时先 webview.remove() 再 releasePanelSlot。
    view.unmount();
    expect(releasePanelSlot).toHaveBeenCalledExactlyOnceWith(
      instanceId,
      'gp-1',
      'task:secret-session-id',
    );
    expect(webviewConnectedAtRelease).toBe(false);
  });

  it('serializes same-scope mounts via GhostPanelGuestRegistry while allowing distinct views and allowMultiple', async () => {
    const registry = new GhostPanelGuestRegistry();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      logToMain: (level: string, scope: string, message: string) => lines.push({ level, scope, message }),
      ghosts: {
        acquirePanelSlot: (key: string, requestId?: string, scope?: string) =>
          registry.acquire(key, { requestId, ownerId: 1, scope }),
        releasePanelSlot: (key: string, token: string, scope?: string) =>
          Promise.resolve({ released: registry.release(key, token, 1, scope) }),
      },
    };

    const first = render(createElement(GhostWebviewBody, { ghost, html: 'panel.html' }));
    await waitFor(() => expect(first.container.querySelector('webview')).not.toBeNull());
    // 单活挂载把服务端签发 token 附在初始 src 供 will-attach-webview 关联并剥离。
    const firstSrc = first.container.querySelector('webview')?.getAttribute('src') ?? '';
    expect(stripGhostPanelSlotTokenFromUrl(firstSrc)).toEqual({
      cleanUrl: 'cindy-ghost://canvas/panel.html',
      token: registry.activeToken(instanceId, 'view:panel.html'),
    });

    // 不同入口页面(panel.html vs main-view.html)可并存,不互相卡 3s。
    const distinctMain = render(createElement(GhostWebviewBody, { ghost, html: 'main-view.html' }));
    await waitFor(() => expect(distinctMain.container.querySelector('webview')).not.toBeNull());

    // allowMultiple=true 直接放行,不走单活互斥,也不携带单活许可 token(避免误绑同文件面板槽位)。
    const multi = render(
      createElement(GhostWebviewBody, { ghost, html: 'panel.html', allowMultiple: true }),
    );
    const multiWebview = multi.container.querySelector('webview');
    expect(multiWebview).not.toBeNull();
    expect(multiWebview?.getAttribute('src')).toBe('cindy-ghost://canvas/panel.html');
    expect(multiWebview?.getAttribute('src')).not.toContain(GHOST_PANEL_SLOT_TOKEN_QUERY_PARAM);

    // 同一入口页面(panel.html)的第二个单活挂载必须等待旧面板卸载。
    const second = render(createElement(GhostWebviewBody, { ghost, html: 'panel.html' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(second.container.querySelector('webview')).toBeNull();

    // 旧面板卸载释放许可后,新面板立即接管。
    first.unmount();
    await waitFor(() => expect(second.container.querySelector('webview')).not.toBeNull());

    second.unmount();
    distinctMain.unmount();
    multi.unmount();
    expect(registry.activeToken(instanceId, 'view:panel.html')).toBeNull();
    expect(registry.activeToken(instanceId, 'view:main-view.html')).toBeNull();
    registry.dispose();
  });

  it('cancels a pending acquire on unmount without creating a webview or leaking the permit', async () => {
    let resolveAcquire!: (value: { acquired: boolean; token: string | null }) => void;
    const acquirePanelSlot = vi.fn<
      (key: string, requestId?: string, scope?: string) => Promise<{ acquired: boolean; token: string | null }>
    >(
      () =>
        new Promise<{ acquired: boolean; token: string | null }>((resolve) => {
          resolveAcquire = resolve;
        }),
    );
    const releasePanelSlot = vi.fn<
      (key: string, token: string, scope?: string) => Promise<{ released: boolean }>
    >(async () => ({ released: true }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      logToMain: (level: string, scope: string, message: string) => lines.push({ level, scope, message }),
      ghosts: { acquirePanelSlot, releasePanelSlot },
    };

    const view = render(body('main-view.html'));
    const requestId = acquirePanelSlot.mock.calls[0]?.[1] as string;
    expect(typeof requestId).toBe('string');
    expect(view.container.querySelector('webview')).toBeNull();

    // 在 acquire 返回前卸载:按 requestId 取消排队,不写 webview 创建/销毁日志。
    view.unmount();
    expect(releasePanelSlot).toHaveBeenCalledWith(instanceId, requestId, 'task:secret-session-id');
    expect(webviewLogs()).toEqual([]);

    // 即使竞态下 main 已签发 token 才返回,也绝不建 webview,并补释该 token 防止泄漏。
    await act(async () => {
      resolveAcquire({ acquired: true, token: 'gp-race' });
    });
    expect(document.querySelectorAll('webview')).toHaveLength(0);
    expect(releasePanelSlot).toHaveBeenCalledWith(instanceId, 'gp-race', 'task:secret-session-id');
    expect(webviewLogs()).toEqual([]);
  });

  it('falls back to recoverable error state if acquirePanelSlot fails while mounted', async () => {
    const acquirePanelSlot = vi
      .fn<() => Promise<{ acquired: boolean; token: string | null }>>()
      .mockRejectedValueOnce(new Error('ipc unavailable'))
      .mockResolvedValueOnce({ acquired: true, token: 'gp-retry' });
    const releasePanelSlot = vi.fn(async () => ({ released: true }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      logToMain: (level: string, scope: string, message: string) => lines.push({ level, scope, message }),
      ghosts: { acquirePanelSlot, releasePanelSlot },
    };

    const view = render(createElement(GhostWebviewBody, { ghost, html: 'panel.html' }));
    const reloadBtn = await waitFor(() =>
      view.getByRole('button', { name: 'settings.ghosts.panelError.reload' }),
    );
    expect(view.container.querySelector('webview')).toBeNull();

    // 点击重载后重新申请许可并恢复 webview。
    act(() => {
      reloadBtn.click();
    });
    await waitFor(() => expect(view.container.querySelector('webview')).not.toBeNull());
    view.unmount();
    expect(releasePanelSlot).toHaveBeenCalledWith(instanceId, 'gp-retry', 'view:panel.html');
    // 许可申请失败时未创建 webview,重载恢复后的正常卸载日志应为 unmount 而非误报 crash。
    expect(webviewLogs()).toEqual([
      {
        text: 'acquire panel slot failed',
        fields: { instanceId, error: 'ipc unavailable' },
      },
      { text: 'webview created', fields: { instanceId } },
      {
        text: 'webview destroyed',
        fields: { instanceId, aliveMs: expect.any(Number), reason: 'unmount' },
      },
    ]);
  });
});
