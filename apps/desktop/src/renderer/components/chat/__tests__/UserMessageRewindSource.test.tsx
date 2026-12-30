// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';

const dialog = vi.hoisted(() => ({ commit: undefined as undefined | ((session: unknown) => void) }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
  useInstalledGhostByInstance: () => undefined,
}));
vi.mock('@/components/chat/RewindPreviewDialog', () => ({
  RewindPreviewDialog: ({ onCommitted }: { onCommitted: (session: unknown) => void }) => {
    dialog.commit = onCommitted;
    return null;
  },
}));

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, PluginUiProvider } from '@/cindy-brain/PluginUiContributions';
import { UserMessage } from '@/components/chat/UserMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import i18n from '@/i18n';
import { getDraft } from '@/lib/composerDraftStore';
import { makerChatStore } from '@/lib/makerChatStore';

beforeEach(() => {
  setDataOwnerGeneration('owner-a');
  remoteProjectsStore.setDeviceSessions('computer-b', 'computer-b', [{ id: 'task' } as Session]);
  vi.spyOn(makerChatStore, 'reloadMessages').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  remoteProjectsStore.clear();
  vi.restoreAllMocks();
});

it.each([
  ['in a task started there', { source: 'desktop' }, ['sent'], 'computer-b'],
  ['after the task moved there', { source: 'shared' }, ['task-move:task:in', 'sent'], 'computer-b'],
  ['before the task moved there', { source: 'shared' }, ['sent', 'task-move:task:in'], undefined],
] as const)('restores the attachment of a message sent %s', (_when, origin, order, expected) => {
  const state = makerChatStore.getSnapshot('task');
  const snapshot = vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue({
    ...state, messages: order.map((clientId) => ({ clientId, role: 'user', content: '' })),
  } as typeof state);
  render(
    <MemoryRouter>
      <PluginUiProvider>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <UserMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content="read this"
              files={[{ name: 'report.pdf', path: '/work/report.pdf' }]}
              workingDir="/work"
              sessionId="task"
              messageClientId="sent"
            />
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </PluginUiProvider>
    </MemoryRouter>,
  );
  fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.moreActions') }), { key: 'Enter' });
  fireEvent.click(screen.getByRole('menuitem', { name: i18n.t('chat.messageActionBar.rewind') }));
  snapshot.mockReturnValue({ ...state, messages: [] });
  act(() => dialog.commit!({ id: 'task', ...origin }));

  const [file] = getDraft('task')!.attachments;
  expect(file).toMatchObject({ name: 'report.pdf', path: '/work/report.pdf' });
  expect(file!.sourceDeviceId).toBe(expected);
});
