// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useRestoredAwaitingQuestions } from '@/lib/restoredAwaitingQuestions';
import { RailNav } from '../RailNav';

const state = vi.hoisted(() => ({ restored: [] as string[] }));

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: unknown }) => children }));

const project = {
  id: 'p-a', title: 'p-a', workingDir: '/synthetic/a', workspaceKind: 'project', status: 'active',
  updatedAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', _count: { messages: 1 },
} as Session;

const Subscriber = () => { useRestoredAwaitingQuestions(); return null; };

function nav() {
  return (
    <>
      <RailNav
        navigate={vi.fn() as never}
        sessions={[project]}
        activeSessionId={undefined}
        manualPinnedOrder={[]}
        pinnedSortBy="recency"
        runningSessionIds={new Set()}
        notifications={new Set()}
        attentionKinds={new Map()}
        urgentSessionIds={new Set()}
        attachedSessionIds={new Set()}
        onReorderPinned={vi.fn()}
      />
      <Subscriber />
    </>
  );
}

const projectsDot = () => document.querySelector('[data-rail-panel-trigger="projects"] > span[aria-hidden]:not(.inline-flex)');

const original = window.electronAPI;
beforeEach(() => {
  Object.assign(window, { electronAPI: { agentIsland: {
    listRestoredAwaitingQuestions: async () => state.restored,
  } } });
});
afterEach(() => {
  cleanup();
  Object.assign(window, { electronAPI: original });
});

it('lights the projects rail button once the restored awaiting list finishes loading', async () => {
  render(nav());
  expect(projectsDot()).toBeNull();
  state.restored = ['p-a'];
  await act(async () => { setDataOwnerGeneration('restored-owner'); });
  await waitFor(() => expect(projectsDot()).not.toBeNull());
});
