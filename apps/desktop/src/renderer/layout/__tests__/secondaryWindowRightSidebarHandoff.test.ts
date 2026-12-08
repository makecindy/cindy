import { describe, expect, it, vi } from 'vitest';

import {
  applySecondaryWindowRightSidebarHandoff,
  yieldRightSidebarToSecondaryWindow,
  type YieldRightSidebarDeps,
} from '../secondaryWindowRightSidebarHandoff';

function makeYieldDeps(overrides?: Partial<YieldRightSidebarDeps>) {
  const deps: YieldRightSidebarDeps = {
    currentSessionId: 'session-1',
    isCollapsed: false,
    isDetached: false,
    getTabSnapshot: vi.fn(() => null),
    getSessionTabs: vi.fn(() => [
      { id: 'browser-1', kind: 'web-browser' },
      { id: 'term-1', kind: 'terminal' },
      { id: 'files-1', kind: 'file-browser' },
    ]),
    releaseBrowserWebview: vi.fn(),
    markTerminalPtyDetached: vi.fn(),
    ensurePersistedExpanded: vi.fn(),
    exitMaximize: vi.fn(),
    collapseSidebarVisually: vi.fn(),
    sendHandoff: vi.fn(),
    ...overrides,
  };
  return deps;
}

describe('yieldRightSidebarToSecondaryWindow', () => {
  it('closes matching open sidebar without overwriting collapsed preference, releases resources, and sends handoff', () => {
    const snapshot = {
      sessionId: 'session-1',
      tabs: [{ id: 'browser-1', kind: 'web-browser', state: { url: 'https://example.com' } }],
      activeTabId: 'browser-1',
      persistable: false as const,
    };
    const deps = makeYieldDeps({
      getTabSnapshot: vi.fn(() => snapshot),
    });

    const yielded = yieldRightSidebarToSecondaryWindow(
      { sessionId: 'session-1', targetWindowId: 42 },
      deps,
    );

    expect(yielded).toBe(true);
    expect(deps.ensurePersistedExpanded).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(deps.releaseBrowserWebview).toHaveBeenCalledWith('browser-1');
    expect(deps.releaseBrowserWebview).toHaveBeenCalledWith('term-1');
    expect(deps.releaseBrowserWebview).toHaveBeenCalledWith('files-1');
    expect(deps.markTerminalPtyDetached).toHaveBeenCalledExactlyOnceWith('term-1');
    expect(deps.exitMaximize).toHaveBeenCalledOnce();
    expect(deps.collapseSidebarVisually).toHaveBeenCalledOnce();
    expect(deps.sendHandoff).toHaveBeenCalledExactlyOnceWith({
      targetWindowId: 42,
      sessionId: 'session-1',
      reveal: true,
      snapshot,
    });
  });

  it('ignores yield when collapsed, detached, or viewing another session', () => {
    for (const overrides of [
      { isCollapsed: true },
      { isDetached: true },
      { currentSessionId: 'session-other' },
      { currentSessionId: null },
    ] satisfies Array<Partial<YieldRightSidebarDeps>>) {
      const deps = makeYieldDeps(overrides);
      expect(
        yieldRightSidebarToSecondaryWindow({ sessionId: 'session-1', targetWindowId: 9 }, deps),
      ).toBe(false);
      expect(deps.collapseSidebarVisually).not.toHaveBeenCalled();
      expect(deps.sendHandoff).not.toHaveBeenCalled();
    }
  });
});

describe('applySecondaryWindowRightSidebarHandoff', () => {
  it('imports snapshot and reveals immediately when already on the target session', () => {
    const snapshot = {
      sessionId: 'session-1',
      tabs: [{ id: 't1', kind: 'web-browser', state: {} }],
      activeTabId: 't1',
      persistable: false as const,
    };
    const importTabSnapshot = vi.fn();
    const revealCurrentSessionSidebar = vi.fn();
    const rememberPendingReveal = vi.fn();

    applySecondaryWindowRightSidebarHandoff(
      'session-1',
      { reveal: true, snapshot },
      {
        currentSessionId: 'session-1',
        importTabSnapshot,
        revealCurrentSessionSidebar,
        rememberPendingReveal,
      },
    );

    expect(importTabSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(revealCurrentSessionSidebar).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(rememberPendingReveal).not.toHaveBeenCalled();
  });

  it('queues pending reveal when handoff arrives before the target session is declared', () => {
    const importTabSnapshot = vi.fn();
    const revealCurrentSessionSidebar = vi.fn();
    const rememberPendingReveal = vi.fn();

    applySecondaryWindowRightSidebarHandoff(
      'session-1',
      { reveal: true, snapshot: null },
      {
        currentSessionId: null,
        importTabSnapshot,
        revealCurrentSessionSidebar,
        rememberPendingReveal,
      },
    );

    expect(importTabSnapshot).not.toHaveBeenCalled();
    expect(revealCurrentSessionSidebar).not.toHaveBeenCalled();
    expect(rememberPendingReveal).toHaveBeenCalledExactlyOnceWith('session-1');
  });

  it('transfers and applies ephemeral pluginFilePreviews across main and secondary chat window handoffs', () => {
    const preview = {
      sessionId: 'session-1',
      instanceId: 'sim',
      resourceViewId: 'studio',
      scope: 'task' as const,
      resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
      fileOpenerAuth: {
        filePath: '/repo/docs/spec.docx',
        workingDir: '/repo',
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 2 },
        approvalToken: 'approved:v1',
        prefRevision: 1,
        prefEpoch: 'epoch-1',
      },
    };
    const deps = makeYieldDeps({
      getSessionPluginFilePreviews: vi.fn(() => [preview]),
    });

    expect(
      yieldRightSidebarToSecondaryWindow({ sessionId: 'session-1', targetWindowId: 42 }, deps),
    ).toBe(true);
    expect(deps.sendHandoff).toHaveBeenCalledExactlyOnceWith({
      targetWindowId: 42,
      sessionId: 'session-1',
      reveal: true,
      snapshot: null,
      pluginFilePreviews: [preview],
    });

    const applyPluginFilePreviews = vi.fn();
    applySecondaryWindowRightSidebarHandoff(
      'session-1',
      { reveal: true, snapshot: null, pluginFilePreviews: [preview] },
      {
        currentSessionId: 'session-1',
        importTabSnapshot: vi.fn(),
        applyPluginFilePreviews,
        revealCurrentSessionSidebar: vi.fn(),
        rememberPendingReveal: vi.fn(),
      },
    );
    expect(applyPluginFilePreviews).toHaveBeenCalledExactlyOnceWith('session-1', [preview]);
  });
});
