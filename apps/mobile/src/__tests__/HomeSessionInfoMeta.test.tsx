// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrStatusResult } from '@cindy/maker-shared';

import type { HomeSessionPrInfo } from '@/session/homeSessionPrStore';

const h = vi.hoisted(() => ({
  mode: 'light' as 'light' | 'dark',
  prInfo: null as HomeSessionPrInfo | null,
}));

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  StyleSheet: {
    create: <T,>(value: T) => value,
    flatten: (style: unknown): Record<string, unknown> => {
      if (!style) return {};
      if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean));
      return style as Record<string, unknown>;
    },
  },
  View: ({ children, style, testID }: any) => {
    const flat = Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : style ?? {};
    return el('div', { 'data-testid': testID, 'data-bg': flat?.backgroundColor }, children);
  },
}));
vi.mock('lucide-react-native', () => ({
  GitMerge: () => el('i', { 'data-icon': 'merged' }),
  GitPullRequest: () => el('i', { 'data-icon': 'open' }),
  GitPullRequestClosed: () => el('i', { 'data-icon': 'closed' }),
  GitPullRequestDraft: () => el('i', { 'data-icon': 'draft' }),
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1, user: { id: 'u1' } }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: 'offline', connectionEpoch: 1, getPresenceAvailability: () => false, invoke: vi.fn() }),
}));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => el('span', {}, children) }));
vi.mock('@/utils/useMinuteNow', () => ({ useMinuteNow: () => 0 }));
vi.mock('@/session/remoteSessionStore', () => ({
  useRemoteSessionStoreVisibility: () => ({ isActive: () => false, onResume: () => () => {} }),
  useRemoteSessionUsage: () => null,
}));
vi.mock('@/theme', async () => {
  const { darkColors, lightColors } = await import('@/theme/tokens');
  return {
    useTheme: () => ({ colors: h.mode === 'dark' ? darkColors : lightColors }),
  };
});
vi.mock('@/session/homeSessionPrStore', () => ({
  homeSessionPrCacheKey: (...parts: unknown[]) => parts.join(':'),
  hydrateHomeSessionPr: vi.fn(async () => {}),
  loadHomeSessionPr: vi.fn(),
  readHomeSessionPr: () => h.prInfo,
  refreshHomeSessionPr: vi.fn(() => 0),
  subscribeHomeSessionPr: () => () => {},
}));

import { HomeRowDisplayContext, HomeSessionInfoMeta } from '@/session/HomeSessionInfoMeta';
import { darkColors, lightColors } from '@/theme/tokens';
import type { RemoteSessionListItem } from '@/session/sessionList';

const baseStatus = {
  ok: true as const,
  owner: 'makecindy',
  repo: 'cindy',
  prNumber: 637,
  title: 'demo',
  htmlUrl: 'https://github.com/makecindy/cindy/pull/637',
  branch: 'fix/ci',
};

const item = {
  lastActivityAt: '2026-12-01T00:00:00Z',
  session: {
    id: 's-1',
    deviceLinkDeviceId: 'dev-1',
    updatedAt: '2026-12-01T00:00:00Z',
  },
} as unknown as RemoteSessionListItem;

const prRef = {
  id: 'pr-1',
  sessionId: 's-1',
  owner: 'makecindy',
  repo: 'cindy',
  prNumber: 637,
  url: 'https://github.com/makecindy/cindy/pull/637',
  firstSeenAt: 1,
  lastSeenAt: 1,
};

let root: Root;
let node: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  node = document.createElement('div');
  root = createRoot(node);
  h.mode = 'light';
  h.prInfo = null;
});

afterEach(async () => {
  await act(async () => root.unmount());
});

// Unit: Mobile HomeSessionInfoMeta renders the unified single-color PR corner dot
// (statusAccent) matching Desktop when an open/draft PR has unresolved review threads
// or failed CI checks, and omits it on clean/merged/closed PRs (DESIGN.md / exceptions/color.md).
describe('HomeSessionInfoMeta PR attention dot', () => {
  it.each([
    ['open with unresolved review threads', { ...baseStatus, status: 'open' as const, unresolvedCount: 2, checks: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 } }, true],
    ['open with failed CI checks only', { ...baseStatus, status: 'open' as const, unresolvedCount: 0, checks: { total: 3, passed: 1, failed: 2, pending: 0, skipped: 0 } }, true],
    ['draft with failed CI checks', { ...baseStatus, status: 'draft' as const, unresolvedCount: 0, checks: { total: 1, passed: 0, failed: 1, pending: 0, skipped: 0 } }, true],
    ['open with passing checks and no unresolved threads', { ...baseStatus, status: 'open' as const, unresolvedCount: 0, checks: { total: 3, passed: 3, failed: 0, pending: 0, skipped: 0 } }, false],
    ['merged with historical failures and unresolved threads', { ...baseStatus, status: 'merged' as const, unresolvedCount: 3, checks: { total: 3, passed: 1, failed: 2, pending: 0, skipped: 0 } }, false],
    ['closed with historical failures and unresolved threads', { ...baseStatus, status: 'closed' as const, unresolvedCount: 1, checks: { total: 2, passed: 0, failed: 2, pending: 0, skipped: 0 } }, false],
  ])('%s', async (_label, status, expectedDot) => {
    h.prInfo = { ref: prRef, status };
    for (const mode of ['light', 'dark'] as const) {
      h.mode = mode;
      await act(async () => {
        root.render(
          el(
            HomeRowDisplayContext.Provider,
            { value: { viewMode: 'list', taskInfoFields: ['pr'] } },
            el(HomeSessionInfoMeta, { item, textStyle: {} }),
          ),
        );
      });
      const dot = node.querySelector('[data-testid="home.sessionInfo.pr.s-1.dot"]');
      if (expectedDot) {
        expect(dot).not.toBeNull();
        expect(dot?.getAttribute('data-bg')).toBe(
          mode === 'dark' ? darkColors.statusAccent : lightColors.statusAccent,
        );
      } else {
        expect(dot).toBeNull();
      }
    }
  });
});
