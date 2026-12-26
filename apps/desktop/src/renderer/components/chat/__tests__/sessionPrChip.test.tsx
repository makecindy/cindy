// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prMocks = vi.hoisted(() => ({
  successfulStatuses: new Map<string, unknown>(),
  linkedRefs: [] as { provider?: string; host?: string; owner: string; repo: string; prNumber: number }[],
  selfDeviceId: undefined as string | undefined,
  registerPrConsumer: vi.fn((_sessionId: string, _deviceId?: string) => () => undefined),
  usePrStatuses: vi.fn((_sessionId?: string) => ({
    successfulStatuses: prMocks.successfulStatuses,
    statuses: prMocks.successfulStatuses,
    refreshError: false,
    fetchStatusesForSession: vi.fn(),
  })),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'pr-chip-test' } }),
  useOptionalAuthDeviceId: () => prMocks.selfDeviceId,
}));
vi.mock('@/contexts/PrRefsContext', () => ({
  usePrStatuses: prMocks.usePrStatuses,
  usePrRefsForSession: () => prMocks.linkedRefs,
  usePrActions: () => ({
    registerPrConsumer: prMocks.registerPrConsumer,
    fetchStatusesForSession: vi.fn(),
    ensurePrStatus: vi.fn(),
    invalidateRemotePrRefs: vi.fn(),
  }),
}));
vi.mock('@/features/device-link/stickySessionOrigin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/device-link/stickySessionOrigin')>()),
  getStickySessionDeviceId: (sessionId?: string | null) =>
    sessionId?.startsWith('device-host::') ? 'device-host' : undefined,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { BotBuddyReplyPill } from '../BotStartedTasks';
import type { PrStatusResult } from '@/lib/gitContext.types';

function renderPill(sessionId: string, hostSessionId?: string) {
  return render(
    <MemoryRouter>
      <BotBuddyReplyPill
        senderSessionId={sessionId}
        senderTitle="Sender task"
        hostSessionId={hostSessionId}
        preview="回信第一行"
        expanded={false}
        onToggle={() => undefined}
      />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  prMocks.usePrStatuses.mockClear();
  prMocks.successfulStatuses = new Map();
  prMocks.linkedRefs = [];
  prMocks.selfDeviceId = undefined;
  prMocks.registerPrConsumer.mockReset();
  prMocks.registerPrConsumer.mockImplementation(() => () => undefined);
});

const linkedRef = (prNumber: number) => ({ provider: 'github', host: 'github.com', owner: 'cyancity', repo: 'cindy', prNumber });

afterEach(() => {
  cleanup();
});

describe('SessionPrChip', () => {
  it('registers a PR consumer for the bare sender session and shows the chip once statuses load late', () => {
    prMocks.linkedRefs = [linkedRef(42)];
    const { rerender } = renderPill('device-9::sender-1');
    expect(prMocks.usePrStatuses).toHaveBeenCalledWith('sender-1');
    expect(prMocks.registerPrConsumer).toHaveBeenCalledWith('sender-1', 'device-9');
    expect(screen.queryByRole('link')).toBeNull();

    prMocks.successfulStatuses = new Map<string, PrStatusResult>([
      ['k1', {
        ok: true, owner: 'cyancity', repo: 'cindy', prNumber: 42, status: 'open',
        title: 'PR 42', htmlUrl: 'https://github.com/cyancity/cindy/pull/42',
        branch: 'feat/x', unresolvedCount: 0,
      }],
    ]);
    rerender(
      <MemoryRouter>
        <BotBuddyReplyPill
          senderSessionId="device-9::sender-1"
          senderTitle="Sender task"
          preview="回信第一行"
          expanded={false}
          onToggle={() => undefined}
        />
      </MemoryRouter>,
    );

    const link = screen.getByRole('link');
    expect(link.getAttribute('href')).toBe('https://github.com/cyancity/cindy/pull/42');
    expect(link.textContent).toContain('#42');
    expect(link.classList.contains('focus-visible:outline-none')).toBe(true);
    expect(link.classList.contains('focus-visible:ring-2')).toBe(true);
    expect(link.classList.contains('focus-visible:ring-[var(--focus-ring)]')).toBe(true);
  });

  it('releases the PR consumer on unmount', () => {
    const unsubscribe = vi.fn();
    prMocks.registerPrConsumer.mockImplementation(() => unsubscribe);
    const { unmount } = renderPill('sender-2');
    expect(prMocks.registerPrConsumer).toHaveBeenCalledWith('sender-2', undefined);
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('falls back to the host device for a bare sender id in a remotely hosted session', () => {
    renderPill('sender-9', 'device-host::host-1');
    expect(prMocks.registerPrConsumer).toHaveBeenCalledWith('sender-9', 'device-host');
  });

  it('queries statuses by the bare sender id and shows no chip while it has no successful PR status', () => {
    renderPill('sender-3');
    expect(prMocks.usePrStatuses).toHaveBeenCalledWith('sender-3');
    expect(prMocks.registerPrConsumer).toHaveBeenCalledWith('sender-3', undefined);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('hides a cached PR status once the sender task no longer links that PR', () => {
    prMocks.successfulStatuses = new Map<string, PrStatusResult>([
      ['github:github.com/cyancity/cindy#42', {
        ok: true, owner: 'cyancity', repo: 'cindy', prNumber: 42, status: 'open',
        title: 'PR 42', htmlUrl: 'https://github.com/cyancity/cindy/pull/42',
        branch: 'feat/x', unresolvedCount: 0,
      }],
    ]);
    const { rerender } = renderPill('sender-4');
    expect(screen.queryByRole('link')).toBeNull();
    prMocks.linkedRefs = [linkedRef(42)];
    rerender(
      <MemoryRouter>
        <BotBuddyReplyPill
          senderSessionId="sender-4"
          senderTitle="Sender task"
          preview="回信第一行"
          expanded={false}
          onToggle={() => undefined}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link').getAttribute('href')).toBe('https://github.com/cyancity/cindy/pull/42');
    prMocks.linkedRefs = [];
    rerender(
      <MemoryRouter>
        <BotBuddyReplyPill
          senderSessionId="sender-4"
          senderTitle="Sender task"
          preview="回信第一行"
          expanded={false}
          onToggle={() => undefined}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('treats the authenticated device id as this computer when registering the sender', () => {
    prMocks.selfDeviceId = 'device-self';
    renderPill('device-self::sender-5');
    expect(prMocks.registerPrConsumer).toHaveBeenCalledWith('sender-5', undefined);
  });
});
