// @vitest-environment jsdom
import { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import en from '@/i18n/locales/en/common.json';
import { sessionsStore } from '@/lib/sessionsStore';
import { markSessionStarting, clearSessionStarting } from '@/lib/sessionStartingStore';
import { addSessionAttention, applyMainSessionAttentionCleared } from '@/lib/sessionAttentionStore';
import { useProviderTasksInUse } from '../useProviderTasksInUse';
import { ProviderTaskPill, ProviderTasksDialog } from '../ProviderTasksInUse';

const providers = [{
  id: 'anthropic', name: 'Anthropic', source: 'builtin', agents: ['claude-code'],
  auth: { method: 'oauth' }, routing: {}, models: { 'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Sonnet 4.6 (catalog)' }] }, connected: true,
}] as unknown as ProviderView[];

function Harness() {
  const { rows, summary } = useProviderTasksInUse('anthropic', providers);
  const [open, setOpen] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  return <>
    <ProviderTaskPill summary={summary} onClick={() => setOpen(true)} />
    {open && <ProviderTasksDialog provider={providers[0]} providerCatalog={providers} rows={rows} summary={summary} onClose={() => setOpen(false)} returnFocus={returnFocus} />}
  </>;
}

describe('provider tasks in use — capped cache', () => {
  // Real capped active bucket -> production task hook -> pill/dialog.
  // 999/1000 rows with only one matching provider prevent using the filtered count;
  // the English resource verifies the exact singular/plural lower-bound wording.
  // Starting state exercises the same running projection as the sidebar. Unit tier.
  it('marks lower bounds only when the raw active cache is full, leaving running counts exact', async () => {
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
    const makeSession = (i: number) => ({
      id: `limit-task-${i}`, title: `Limit task ${i}`, agentKind: 'cc', model: 'claude-sonnet-4-6',
      providerId: 'anthropic', status: 'active', workspaceKind: 'dialogue',
      updatedAt: '2026-12-04T00:00:00Z', ...(i ? { hiddenAt: '2026-12-04T00:00:00Z' } : {}),
    } as import('@/lib/ccAgent.types').Session);
    const sessions = Array.from({ length: 1000 }, (_, i) => makeSession(i));
    const list = vi.fn().mockResolvedValue(sessions.slice(0, 999));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { localDb: { sessions: { list } } } });
    sessionsStore.reset();
    try {
      render(<MemoryRouter><I18nextProvider i18n={i18n}><Harness /></I18nextProvider></MemoryRouter>);
      const pill = await screen.findByRole('button', { name: '1 session uses this provider. Click to view' });
      expect(within(pill).getByText('1 session in use')).toBeTruthy();
      fireEvent.click(pill);
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('1 total')).toBeTruthy();
      expect(within(dialog).getByRole('heading', { name: 'Idle (1)' })).toBeTruthy();
      expect(within(dialog).getByTitle('claude-sonnet-4-6').textContent).toBe('Sonnet 4.6 (catalog)');
      expect(within(dialog).queryByText('Showing 1 recently active session')).toBeNull();
      list.mockResolvedValue(sessions);
      await act(async () => { await sessionsStore.forceRefresh('active'); });
      expect(within(dialog).getByText('1+ total')).toBeTruthy();
      expect(within(dialog).getByRole('heading', { name: 'Idle (1+)' })).toBeTruthy();
      expect(within(dialog).getByText('Showing 1 recently active session')).toBeTruthy();
      fireEvent.keyDown(dialog, { key: 'Escape' });
      const truncatedPill = await screen.findByRole('button', { name: '1+ sessions use this provider. Click to view' });
      expect(within(truncatedPill).getByText('1+ sessions in use')).toBeTruthy();
      act(() => markSessionStarting(sessions[0].id));
      const running = await screen.findByRole('button', { name: '1+ sessions use this provider; 1 running. Click to view' });
      expect(within(running).getByText('1 running')).toBeTruthy();
      fireEvent.click(running);
      const runningDialog = await screen.findByRole('dialog');
      expect(within(runningDialog).getByText('1 running')).toBeTruthy();
      expect(document.getElementById(runningDialog.getAttribute('aria-describedby')!)?.textContent).toContain('1+ total');
      expect(within(runningDialog).getByRole('heading', { name: 'Active (1+)' })).toBeTruthy();
      fireEvent.keyDown(runningDialog, { key: 'Escape' });
      act(() => {
        clearSessionStarting(sessions[0].id);
        addSessionAttention(sessions[0].id, 'awaiting');
      });
      const awaiting = await screen.findByRole('button', { name: '1+ sessions use this provider. Click to view' });
      expect(within(awaiting).getByText('1+ awaiting your input')).toBeTruthy();
      act(() => addSessionAttention(sessions[0].id, 'error'));
      expect(within(awaiting).getByText('1+ failed')).toBeTruthy();
    } finally {
      cleanup();
      clearSessionStarting(sessions[0].id);
      applyMainSessionAttentionCleared(sessions[0].id, 'explicit');
      sessionsStore.reset();
    }
  });

});
