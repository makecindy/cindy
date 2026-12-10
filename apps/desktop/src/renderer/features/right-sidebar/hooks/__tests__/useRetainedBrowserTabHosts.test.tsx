// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type TestTab = { id: string; kind: string };
type TestBucket = { hydrated: boolean; tabs: TestTab[] };
type TestHost = ReturnType<typeof tabHost>;

const mocks = vi.hoisted(() => ({
  peek: vi.fn((_tabId: string) => null),
  isTabHostedHere: vi.fn((_tabId: string) => true),
  getBucket: vi.fn((_sessionId: string): TestBucket => ({ hydrated: true, tabs: [] })),
}));

vi.mock('../../lib/browserWebviewPool', () => ({
  browserWebviewPool: {
    peek: mocks.peek,
    onRelease: () => () => {},
    onEntryCreated: () => () => {},
  },
}));
vi.mock('../../lib/tabHosting', () => ({
  isTabHostedHere: mocks.isTabHostedHere,
}));
vi.mock('../../store', () => ({
  getBucket: mocks.getBucket,
  subscribe: () => () => {},
}));

import { useRetainedBrowserTabHosts } from '../useRetainedBrowserTabHosts';

function tabHost() {
  return {
    tab: { id: 'orca-tab', kind: 'orca-workers' } as never,
    sessionId: 'session-a',
    workdir: '/repo',
    remoteHostId: null,
    deviceLinkDeviceId: null,
  };
}

function unsavedPreview(hosts: readonly string[]) {
  const preview = document.createElement('div');
  preview.dataset.previewAnnotationUnsaved = 'true';
  preview.dataset.previewAncestorHosts = JSON.stringify(hosts);
  document.body.append(preview);
  return preview;
}

describe('useRetainedBrowserTabHosts', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.clearAllMocks();
  });

  it('keeps a non-browser descriptor eligible until its unsaved preview can be evaluated', () => {
    const host: TestHost = tabHost();
    const tabId = 'orca-tab';
    mocks.getBucket.mockReturnValue({
      hydrated: true,
      tabs: [{ id: tabId, kind: 'orca-workers' }],
    });
    const { result, rerender } = renderHook(
      ({ current }: { current: readonly TestHost[] }) =>
        useRetainedBrowserTabHosts(current as never),
      { initialProps: { current: [host] } },
    );
    expect(result.current).toHaveLength(1);

    unsavedPreview([host.sessionId, tabId]);
    act(() => {
      rerender({ current: [] });
    });

    expect(mocks.isTabHostedHere).toHaveBeenCalledWith(tabId);
    expect(result.current).toEqual([host]);
  });
});
