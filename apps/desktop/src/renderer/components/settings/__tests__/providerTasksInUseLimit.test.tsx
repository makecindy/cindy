// @vitest-environment jsdom
import { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import en from '@/i18n/locales/en/common.json';
import type { Session } from '@/lib/ccAgent.types';
import { sessionsStore } from '@/lib/sessionsStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { markSessionStarting, clearSessionStarting } from '@/lib/sessionStartingStore';
import { addSessionAttention, applyMainSessionAttentionCleared } from '@/lib/sessionAttentionStore';
import { useProviderTasksInUse } from '../useProviderTasksInUse';
import { ProviderTaskListRow, ProviderTaskPill, ProviderTasksDialog } from '../ProviderTasksInUse';

const providers = [{
  id: 'anthropic', name: 'Anthropic', source: 'builtin', agents: ['claude-code'],
  auth: { method: 'oauth' }, routing: {}, models: { 'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Sonnet 4.6 (catalog)' }] }, connected: true,
}] as unknown as ProviderView[];

function Harness({ routeScoped }: { routeScoped?: boolean }) {
  const { rows, summary } = useProviderTasksInUse('anthropic', providers);
  const [open, setOpen] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  return <>
    <ProviderTaskPill summary={summary} onClick={() => setOpen(true)} />
    {open && <ProviderTasksDialog routeScoped={routeScoped} providerName={providers[0].name} rows={rows} summary={summary} onClose={() => setOpen(false)} returnFocus={returnFocus} />}
  </>;
}

describe('provider tasks in use — capped cache', () => {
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

it.each(['idle', 'running'] as const)('separates effective and pending route labels while the task is %s', async (status) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  const manualModel = 'claude-sonnet-4-6';
  const routeAModel = 'claude-opus-4-6';
  const routeBModel = 'claude-haiku-4-5';
  const parent = { id: 'auto:anthropic', name: 'Anthropic' };
  const makeRoute = (id: string, name: string, model: string) => ({
    id, name, parent, strategy: 'order',
    candidates: [{ agentKind: 'cc', providerId: 'anthropic', model }],
  });
  const routeA = makeRoute('src:a', 'Route A model', routeAModel);
  const routeB = makeRoute('src:b', 'Route B model', routeBModel);
  const get = vi.fn().mockResolvedValue({ routes: [routeA, routeB] });
  const binding = (id: string, pendingSwitch = false): Session['modelGroupBinding'] => ({
    selection: { type: 'route', id }, routeName: parent.name, parentId: parent.id,
    isSourceRoute: true, autoSwitch: true, pendingSwitch,
  });
  const session = {
    id: `route-transition-${status}`, title: 'Route transition', agentKind: 'cc', model: manualModel,
    providerId: 'anthropic', status: 'active', workspaceKind: 'dialogue', updatedAt: '2026-12-04T00:00:00Z',
    modelGroupBinding: binding(routeA.id, true),
  } as Session;
  const list = vi.fn().mockResolvedValue([session]);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessions: { list } }, modelGroups: { get },
  } });
  sessionsStore.reset();
  if (status === 'running') markSessionStarting(session.id);
  const update = async (patch: Partial<Session>) => {
    list.mockResolvedValue([{ ...session, ...patch }]);
    await act(async () => { await sessionsStore.forceRefresh('active'); });
  };
  try {
    render(<MemoryRouter><I18nextProvider i18n={i18n}><Harness /></I18nextProvider></MemoryRouter>);
    const label = status === 'running'
      ? '1 session uses this provider; 1 running. Click to view'
      : '1 session uses this provider. Click to view';
    fireEvent.click(await screen.findByRole('button', { name: label }));
    const dialog = await screen.findByRole('dialog');
    const row = within(dialog).getByText('Route transition').closest<HTMLElement>('.provider-task-row')!;
    const current = () => within(row.firstElementChild as HTMLElement);
    const next = () => within(row.querySelector('[data-provider-task-next-turn]') as HTMLElement);

    await within(row).findByText('Next turn → Route A model');
    expect(current().getByTitle(manualModel).textContent).toBe('Sonnet 4.6 (catalog)');
    expect(current().queryByText('Smart routing')).toBeNull();
    expect(next().getByRole('button', { name: 'Smart routing' })).toBeTruthy();
    expect(get).toHaveBeenCalled();

    await update({ model: routeAModel, modelGroupBinding: binding(routeA.id) });
    expect(current().getByTitle(routeAModel)).toBeTruthy();
    expect(current().getByRole('button', { name: 'Smart routing' })).toBeTruthy();
    expect(row.querySelector('[data-provider-task-next-turn]')).toBeNull();

    await update({ model: routeAModel, modelGroupBinding: binding(routeB.id, true) });
    expect(current().getByTitle(routeAModel)).toBeTruthy();
    expect(current().queryByText('Smart routing')).toBeNull();
    expect(next().getByText('Next turn → Route B model')).toBeTruthy();
    expect(next().getByRole('button', { name: 'Smart routing' })).toBeTruthy();

    await update({ model: routeBModel, modelGroupBinding: binding(routeB.id) });
    expect(current().getByRole('button', { name: 'Smart routing' })).toBeTruthy();
    expect(row.querySelector('[data-provider-task-next-turn]')).toBeNull();

    await update({
      model: routeBModel, modelGroupBinding: binding(routeB.id), runtimePending: {
        generation: 2, source: 'agent', profile: {
          agentKind: 'claude-code', model: manualModel, providerId: 'anthropic', effort: null, fastMode: false,
        },
      },
    });
    expect(current().getByTitle(routeBModel)).toBeTruthy();
    expect(current().getByRole('button', { name: 'Smart routing' })).toBeTruthy();
    expect(next().getByText('Next turn → Sonnet 4.6 (catalog)')).toBeTruthy();
    expect(next().queryByText('Smart routing')).toBeNull();

    await update({ model: manualModel, modelGroupBinding: null });
    expect(current().getByTitle(manualModel)).toBeTruthy();
    expect(current().queryByText('Smart routing')).toBeNull();
    expect(row.querySelector('[data-provider-task-next-turn]')).toBeNull();
  } finally {
    cleanup();
    clearSessionStarting(session.id);
    sessionsStore.reset();
  }
});

it.each(['provider', 'route'] as const)('reads a cold switch intent when opening the %s dialog and ignores stale responses after authoritative pushes', async (entry) => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  const session = {
    id: `cold-provider-intent-${entry}`, title: 'Cold switch', agentKind: 'cc', model: 'claude-sonnet-4-6',
    providerId: 'anthropic', status: 'active', workspaceKind: 'dialogue', updatedAt: '2026-12-04T00:00:00Z',
  } as Session;
  const authoritative = { targetAgentKind: 'claude-code', model: 'claude-opus-4-6', providerId: 'anthropic' };
  let lateResponse: (value: typeof authoritative | null) => void = () => {};
  const getSessionAgentSwitchIntent = vi.fn()
    .mockResolvedValueOnce(authoritative)
    .mockImplementation(() => new Promise(resolve => { lateResponse = resolve; }));
  let publishPatch: (event: { sessionId: string; patch: object }) => void = () => {};
  const unsubscribe = vi.fn();
  const onPatched = vi.fn((listener: typeof publishPatch) => {
    publishPatch = listener;
    return unsubscribe;
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: { sessions: { list: vi.fn().mockResolvedValue([session]) }, sessionsPush: { onPatched } },
    maker: { getSessionAgentSwitchIntent },
  } });
  sessionsStore.reset();
  try {
    render(<MemoryRouter><I18nextProvider i18n={i18n}><Harness routeScoped={entry === 'route'} /></I18nextProvider></MemoryRouter>);
    const pill = await screen.findByRole('button', { name: '1 session uses this provider. Click to view' });
    expect(getSessionAgentSwitchIntent).not.toHaveBeenCalled();
    expect(makerChatStore.getAgentSwitchIntent(session.id)).toBeNull();
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog');
    const row = within(dialog).getByText('Cold switch').closest<HTMLElement>('.provider-task-row')!;
    await within(row).findByText(/^Next turn → .*opus/i);
    expect(row.querySelector('[data-provider-task-next-turn]')?.getAttribute('data-provider-task-next-turn')).toBe('pendingSwitch');
    expect(getSessionAgentSwitchIntent).toHaveBeenCalledExactlyOnceWith(session.id);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    act(() => makerChatStore.mirrorAgentSwitchIntent(session.id, null));
    fireEvent.click(pill);
    await screen.findByRole('dialog');
    expect(getSessionAgentSwitchIntent).toHaveBeenCalledTimes(2);
    await act(async () => {
      publishPatch({ sessionId: session.id, patch: { agentSwitchIntent: null, agentSwitchIntentCanceled: true } });
      lateResponse(authoritative);
    });
    expect(makerChatStore.getAgentSwitchIntent(session.id)).toBeNull();
    expect(screen.queryByText(/^Next turn →/)).toBeNull();

    const newIntent = { ...authoritative, model: 'claude-haiku-4-5' };
    act(() => publishPatch({ sessionId: session.id, patch: { agentSwitchIntent: newIntent } }));
    expect(screen.getByText(/^Next turn → .*haiku/i)).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    fireEvent.click(pill);
    const reopened = await screen.findByRole('dialog');
    expect(getSessionAgentSwitchIntent).toHaveBeenCalledTimes(3);
    const previousIntent = makerChatStore.getAgentSwitchIntent(session.id);
    await act(async () => {
      publishPatch({ sessionId: session.id, patch: { agentSwitchIntent: { ...newIntent } } });
      lateResponse(null);
    });
    expect(makerChatStore.getAgentSwitchIntent(session.id)).toBe(previousIntent);
    expect(within(reopened).getByText(/^Next turn → .*haiku/i)).toBeTruthy();
    fireEvent.keyDown(reopened, { key: 'Escape' });
    expect(unsubscribe).toHaveBeenCalledTimes(3);
  } finally {
    cleanup();
    makerChatStore.mirrorAgentSwitchIntent(session.id, null);
    sessionsStore.reset();
  }
});


it('renders disabled warnings in the next-turn slot and keeps planned targets neutral', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  const warning = (reason: 'source' | 'model', title: string, planned = false) => <ProviderTaskListRow
    row={{ status: 'idle', activityAt: '2026-12-04T00:00:00Z', agentKind: 'cc',
      nextTurn: { kind: 'disabledSource', disabledReason: reason, ...(planned ? { modelName: 'Demo target' } : {}) } }}
    fallback={{ sessionId: title, title, model: 'Demo model' }} onClose={() => {}} planned={planned} />;
  const { container, unmount } = render(<MemoryRouter><I18nextProvider i18n={i18n}>
    {warning('source', 'Route task')}{warning('model', 'Model task')}{warning('source', 'Planned task', true)}
  </I18nextProvider></MemoryRouter>);
  try {
    const slots = Array.from(container.querySelectorAll('[data-provider-task-next-turn="disabledSource"]'));
    expect(slots.map(slot => slot.textContent)).toEqual([
      'Source disabled · Switches automatically on next turn', 'Model disabled · Switches automatically on next turn',
    ]);
    expect(slots.every(slot => slot.classList.contains('text-[var(--warning-fg)]'))).toBe(true);
    const planned = container.querySelector('[data-provider-task-planned-target]');
    expect(planned?.textContent).toContain('Demo target');
    expect(planned?.classList.contains('text-[var(--text-secondary)]')).toBe(true);
  } finally {
    unmount();
  }
});
