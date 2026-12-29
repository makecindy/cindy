// @vitest-environment jsdom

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

    view.rerender(body('other-view.html'));
    act(() => {
      const webview = view.container.querySelector('webview');
      webview?.dispatchEvent(new Event('render-process-gone'));
    });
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
    const raw = lines.map((line) => line.message).join('\n');
    expect(raw).not.toContain('secret-session-id');
    expect(raw).not.toContain('session=');
    expect(raw).not.toContain('.html');
  });
});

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
    expect(view.container.querySelector('webview')).toBeNull();

    await act(async () => {
      resolveAcquire({ acquired: true, token: 'gp-1' });
    });
    mountedWebview = view.container.querySelector('webview');
    expect(mountedWebview).not.toBeNull();
    expect(mountedWebview?.isConnected).toBe(true);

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
    const firstSrc = first.container.querySelector('webview')?.getAttribute('src') ?? '';
    expect(stripGhostPanelSlotTokenFromUrl(firstSrc)).toEqual({
      cleanUrl: 'cindy-ghost://canvas/panel.html',
      token: registry.activeToken(instanceId, 'view:panel.html'),
    });

    const distinctMain = render(createElement(GhostWebviewBody, { ghost, html: 'main-view.html' }));
    await waitFor(() => expect(distinctMain.container.querySelector('webview')).not.toBeNull());

    const multi = render(
      createElement(GhostWebviewBody, { ghost, html: 'panel.html', allowMultiple: true }),
    );
    const multiWebview = multi.container.querySelector('webview');
    expect(multiWebview).not.toBeNull();
    expect(multiWebview?.getAttribute('src')).toBe('cindy-ghost://canvas/panel.html');
    expect(multiWebview?.getAttribute('src')).not.toContain(GHOST_PANEL_SLOT_TOKEN_QUERY_PARAM);

    const second = render(createElement(GhostWebviewBody, { ghost, html: 'panel.html' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(second.container.querySelector('webview')).toBeNull();

    first.unmount();
    await waitFor(() => expect(second.container.querySelector('webview')).not.toBeNull());

    second.unmount();
    distinctMain.unmount();
    expect(registry.hasActiveHolderForInstance(instanceId)).toBe(true);
    multi.unmount();
    await waitFor(() => expect(registry.hasActiveHolderForInstance(instanceId)).toBe(false));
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

    view.unmount();
    expect(releasePanelSlot).toHaveBeenCalledWith(instanceId, requestId, 'task:secret-session-id');
    expect(webviewLogs()).toEqual([]);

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

    act(() => {
      reloadBtn.click();
    });
    await waitFor(() => expect(view.container.querySelector('webview')).not.toBeNull());
    view.unmount();
    expect(releasePanelSlot).toHaveBeenCalledWith(instanceId, 'gp-retry', 'view:panel.html');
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

it('hands a task-scoped page back after moving windows without reusing the old WebView permit', async () => {
  const registry = new GhostPanelGuestRegistry();
  let owner = 1;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    logToMain: vi.fn(),
    ghosts: {
      acquirePanelSlot: (key: string, requestId?: string, scope?: string) =>
        registry.acquire(key, { requestId, ownerId: owner, scope }),
      releasePanelSlot: (key: string, token: string, scope?: string) =>
        Promise.resolve({ released: registry.release(key, token, owner, scope) }),
    },
  };
  const scope = 'task:secret-session-id';
  const tokens = [];
  try {
    for (owner of [1, 2, 1]) {
      const view = render(body('main-view.html'));
      await act(async () => {});
      const webview = view.container.querySelector('webview')!;
      const token = registry.activeToken(instanceId, scope);
      expect(token).toBeTruthy();
      expect(stripGhostPanelSlotTokenFromUrl(webview.getAttribute('src')!)).toEqual({
        cleanUrl: 'cindy-ghost://canvas/main-view.html?session=secret-session-id', token,
      });
      tokens.push(token);
      view.unmount();
      expect(webview.isConnected).toBe(false);
      expect(registry.hasActiveHolderForInstance(instanceId)).toBe(false);
    }
    expect(new Set(tokens).size).toBe(3);
  } finally {
    registry.dispose();
  }
});
