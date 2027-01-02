// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';
import type { BotImConnectionView } from '../../../../shared/botImConnection';
import { BotImConnectionDialog } from '../BotImConnectionDialog';
import type { BotImConnectionApi } from '../botImConnectionClient';

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useInRouterContext: () => true,
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

vi.mock('@/lib/scrollbarAutoHide', () => ({
  flashScrollbar: () => {},
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

afterEach(() => {
  cleanup();
});

const connection: BotImConnectionView = {
  id: 'conn-1',
  botId: 'bot-1',
  channel: 'telegram',
  createdAt: 1,
  botContextId: '123456',
  identity: { username: 'mia_bot', ownerUserId: null },
  status: { kind: 'connected', appId: '123456' },
};

const lane = {
  sessionId: 's-group',
  kind: 'group' as const,
  chatId: '-1001',
  threadId: null,
  name: 'Hulu Report',
  state: 'idle' as const,
  lastActivityAt: null,
  contextMessageCount: 0,
};

describe('BotImConnectionDialog task reset confirmation stacking', () => {
  it('renders the task reset confirmation above the connection dialog and resets on confirm', async () => {
    const resetLane = vi.fn(async () => ({ connectionId: connection.id, lanes: [lane] }));
    const api = {
      list: vi.fn(async () => ({ connections: [connection] })),
      listLanes: vi.fn(async () => ({ connectionId: connection.id, lanes: [lane] })),
      resetLane,
      onChanged: vi.fn(() => () => undefined),
    } as unknown as BotImConnectionApi;

    render(
      <ConfirmDialogProvider>
        <BotImConnectionDialog connection={connection} api={api} botName="Mia" open />
      </ConfirmDialogProvider>,
    );

    const dialog = await screen.findByRole('dialog');
    expect(dialog.className).toContain('z-modal-raised');

    fireEvent.click(screen.getByRole('button', { name: /bots\.channels\.lanes\.expand/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.lanes.resetAria:{"lane":"Hulu Report"}' }));

    const prompt = await screen.findByRole('alertdialog');
    const overlay = prompt.closest('.modal-scrim') as HTMLElement | null;
    expect(overlay).not.toBeNull();
    expect(Number(prompt.style.zIndex)).toBe(Z_INDEX_LAYERS['modal-nested']);
    expect(Number(overlay!.style.zIndex)).toBeGreaterThan(Z_INDEX_LAYERS['modal-raised']);

    fireEvent.click(within(prompt).getByRole('button', { name: 'bots.channels.lanes.resetConfirm.confirm' }));
    await waitFor(() => expect(resetLane).toHaveBeenCalledWith({ id: connection.id, sessionId: lane.sessionId }));
  });
});
