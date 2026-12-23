// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { modelGroupSourceKey, type ModelGroupAlignmentPlanView, type ModelGroupAlignmentTaskView } from '../../../../shared/modelGroups';
import { localProviderTaskIndex } from '../providerTaskRows';
import { ModelGroupAlignment } from '../ModelGroupAlignment';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, values?: { destinations?: string; target?: string; name?: string; count?: number }) => {
    if (key.endsWith('.destinationCount')) return `${values?.name}（${values?.count} 个）`;
    return values?.target ?? values?.destinations ?? key;
  } }),
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/hooks/useWindowVisible', () => ({ useWindowShown: () => true }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn() } }));

const key = 'modelGroups.alignment';
const task: ModelGroupAlignmentTaskView = {
  sessionId: 'first', title: 'First task', model: 'test-model', agentKind: 'codex', activeAt: 1, running: false,
};
const plan: ModelGroupAlignmentPlanView = {
  planId: 'alignment', total: 2, unassigned: 0, sources: [], aligned: false, blocked: [],
  moves: [{ sessionId: task.sessionId, title: task.title, from: 'a', to: 'b', targetKey: 'b' }],
  details: {
    older: 0, actualRatio: [2, 0], targetRatio: [1, 1], sources: [], proposed: [task], unchanged: [], unchangedCounts: [],
    pending: [{ ...task, sessionId: 'second', title: 'Second task', planId: 'pending' }],
  },
};
const applied: ModelGroupAlignmentPlanView = {
  ...plan, moves: [], details: { ...plan.details!, proposed: [], pending: [...plan.details!.pending, { ...task, planId: plan.planId }] },
};
const undone: ModelGroupAlignmentPlanView = { ...plan, details: { ...plan.details!, pending: [] } };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function openAlignment(props: Partial<React.ComponentProps<typeof ModelGroupAlignment>> = {}, initialPlan = plan) {
  const api = {
    alignmentPlan: vi.fn().mockResolvedValue(initialPlan),
    alignmentApply: vi.fn().mockResolvedValue({ pending: 1 }),
    alignmentUndo: vi.fn().mockResolvedValue(undefined),
  };
  vi.stubGlobal('electronAPI', { modelGroups: api });
  render(<MemoryRouter><ModelGroupAlignment routeId="route" strategy="weighted" revision={{}} sourceLabels={new Map()} {...props} /></MemoryRouter>);
  const entry = await screen.findByRole<HTMLButtonElement>('button', { name: `${key}.entry` });
  fireEvent.click(entry);
  const dialog = within(await screen.findByRole('dialog'));
  await waitFor(() => expect(dialog.getByRole<HTMLButtonElement>('button', { name: `${key}.apply` }).disabled).toBe(false));
  return { api, entry, dialog };
}

describe('alignment background refresh', () => {
  it('revalidates on open and after session patches without dimming the entry or dialog', async () => {
    const opening = Promise.withResolvers<ModelGroupAlignmentPlanView>();
    const background = Promise.withResolvers<ModelGroupAlignmentPlanView>();
    const api = { alignmentPlan: vi.fn().mockResolvedValueOnce(plan)
      .mockReturnValueOnce(opening.promise).mockReturnValueOnce(background.promise) };
    let patch: ((value: { patch: { lastActivityAt: number } }) => void) | undefined;
    vi.stubGlobal('electronAPI', { modelGroups: api, localDb: { sessionsPush: {
      onPatched: (listen: typeof patch) => { patch = listen; return () => { patch = undefined; }; },
    } } });
    render(<MemoryRouter><ModelGroupAlignment routeId="route" strategy="weighted" revision={{}} sourceLabels={new Map()} /></MemoryRouter>);
    const entry = await screen.findByRole<HTMLButtonElement>('button', { name: `${key}.entry` });
    fireEvent.click(entry);
    const dialog = await screen.findByRole('dialog');
    const body = dialog.querySelector('.alignment-plan-body')!;
    const apply = within(dialog).getByRole<HTMLButtonElement>('button', { name: `${key}.apply` });
    const expectInteractive = () => {
      expect(entry.disabled).toBe(false);
      expect(apply.disabled).toBe(false);
      expect(body.hasAttribute('inert')).toBe(false);
      expect(body.classList.contains('opacity-60')).toBe(false);
    };
    expectInteractive();
    await act(async () => opening.resolve(structuredClone(plan)));
    expect(api.alignmentPlan).toHaveBeenCalledTimes(2);
    vi.useFakeTimers();
    try {
      act(() => patch?.({ patch: { lastActivityAt: 2 } }));
      act(() => vi.advanceTimersByTime(999));
      expect(api.alignmentPlan).toHaveBeenCalledTimes(2);
      act(() => vi.advanceTimersByTime(1));
      expect(api.alignmentPlan).toHaveBeenCalledTimes(3);
      expectInteractive();
      await act(async () => background.resolve({ ...plan, details: { ...plan.details!, proposed: [{ ...task, title: 'Updated task' }] } }));
      expect(within(dialog).getByText('Updated task')).toBeTruthy();
      expectInteractive();

      api.alignmentPlan.mockRejectedValueOnce(new Error('background refresh failed'));
      act(() => patch?.({ patch: { lastActivityAt: 3 } }));
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(within(dialog).queryByRole('alert')).toBeNull();
      expect(within(dialog).getByText('Updated task')).toBeTruthy();
      expectInteractive();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains the plan across equivalent route snapshots and blocks actions after a weight or switch change', async () => {
    const api = { alignmentPlan: vi.fn().mockResolvedValue(plan) };
    vi.stubGlobal('electronAPI', { modelGroups: api });
    const revision = {
      strategy: 'weighted', name: 'First name', sources: [{ providerId: 'openai', weight: 1 }],
    };
    const component = (current: object) => <MemoryRouter><ModelGroupAlignment routeId="route" strategy="weighted"
      revision={current} sourceLabels={new Map()} /></MemoryRouter>;
    const view = render(component(revision));
    const entry = await screen.findByRole<HTMLButtonElement>('button', { name: `${key}.entry` });
    fireEvent.click(entry);
    await waitFor(() => expect(entry.disabled).toBe(false));
    const dialog = within(await screen.findByRole('dialog'));
    const apply = dialog.getByRole<HTMLButtonElement>('button', { name: `${key}.apply` });
    const reads = api.alignmentPlan.mock.calls.length;
    view.rerender(component({ ...structuredClone(revision), name: 'New name', hidden: true, stoppedModels: [] }));
    expect(api.alignmentPlan).toHaveBeenCalledTimes(reads);
    expect(apply.disabled).toBe(false);

    const changed = Promise.withResolvers<ModelGroupAlignmentPlanView>();
    api.alignmentPlan.mockReturnValueOnce(changed.promise);
    view.rerender(component({ ...revision, sources: [{ providerId: 'openai', weight: 2 }] }));
    expect(api.alignmentPlan).toHaveBeenCalledTimes(reads + 1);
    expect(apply.disabled).toBe(true);
    await act(async () => changed.reject(new Error('refresh failed')));
    expect(dialog.getByRole('button', { name: 'commonUi.retry' })).toBeTruthy();
    expect(apply.disabled).toBe(true);

    view.rerender(component({ ...revision, sources: [{ providerId: 'openai', weight: 2, off: true }] }));
    await waitFor(() => expect(apply.disabled).toBe(false));
    expect(api.alignmentPlan).toHaveBeenCalledTimes(reads + 2);
  });
});

describe('alignment plan refresh recovery', () => {
  it('only rereads the plan when retrying a failed refresh after applying', async () => {
    const { api, dialog } = await openAlignment();
    api.alignmentPlan.mockRejectedValueOnce(new Error('refresh failed')).mockResolvedValueOnce(applied);
    const apply = dialog.getByRole<HTMLButtonElement>('button', { name: `${key}.apply` });
    const undo = dialog.getByRole<HTMLButtonElement>('button', { name: `${key}.undo` });
    fireEvent.click(apply);
    const retry = await dialog.findByRole('button', { name: 'commonUi.retry' });
    expect(dialog.getByRole('alert').textContent).toBe(`${key}.error`);
    expect(apply.disabled).toBe(true);
    expect(undo.disabled).toBe(true);
    fireEvent.click(apply);
    fireEvent.click(undo);
    const reads = api.alignmentPlan.mock.calls.length;
    fireEvent.click(retry);
    await waitFor(() => expect(undo.disabled).toBe(false));
    expect(api.alignmentPlan).toHaveBeenCalledTimes(reads + 1);
    expect(api.alignmentApply).toHaveBeenCalledTimes(1);
    expect(api.alignmentUndo).not.toHaveBeenCalled();
    expect(dialog.queryByRole('alert')).toBeNull();
    expect(dialog.queryByRole('button', { name: `${key}.apply` })).toBeNull();
  });

  it('can reopen and reread the plan after the refresh following undo fails', async () => {
    const { api, entry, dialog } = await openAlignment();
    api.alignmentPlan.mockRejectedValueOnce(new Error('refresh failed')).mockResolvedValueOnce(undone);
    fireEvent.click(dialog.getByRole('button', { name: `${key}.undo` }));
    await dialog.findByRole('button', { name: 'commonUi.retry' });
    fireEvent.click(dialog.getByRole('button', { name: `${key}.cancel` }));
    expect(entry.disabled).toBe(false);
    const reads = api.alignmentPlan.mock.calls.length;
    fireEvent.click(entry);
    const reopened = within(await screen.findByRole('dialog'));
    await waitFor(() => expect(reopened.getByRole<HTMLButtonElement>('button', { name: `${key}.apply` }).disabled).toBe(false));
    expect(reopened.queryByRole('button', { name: `${key}.undo` })).toBeNull();
    expect(api.alignmentPlan).toHaveBeenCalledTimes(reads + 1);
    expect(api.alignmentUndo).toHaveBeenCalledTimes(1);
    expect(api.alignmentApply).not.toHaveBeenCalled();
  });

  it('retries a failed window change with the selected window while keeping stale actions disabled', async () => {
    const { api, entry, dialog } = await openAlignment();
    const refresh = Promise.withResolvers<ModelGroupAlignmentPlanView>();
    api.alignmentPlan.mockReturnValueOnce(refresh.promise);
    fireEvent.click(dialog.getAllByRole('radio', { name: `${key}.activityDays` })[2]!);
    expect(api.alignmentPlan).toHaveBeenLastCalledWith({ routeId: 'route', activityWindow: '7' });
    expect(entry.disabled).toBe(true);
    const apply = dialog.getByRole<HTMLButtonElement>('button', { name: `${key}.apply` });
    expect(apply.disabled).toBe(true);
    expect(dialog.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
    await act(async () => refresh.reject(new Error('refresh failed')));
    expect(apply.disabled).toBe(true);
    expect(entry.disabled).toBe(false);
    fireEvent.click(await dialog.findByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(apply.disabled).toBe(false));
    expect(api.alignmentPlan).toHaveBeenLastCalledWith({ routeId: 'route', activityWindow: '7' });
    expect(api.alignmentApply).not.toHaveBeenCalled();
    expect(api.alignmentUndo).not.toHaveBeenCalled();
  });

  it('keeps an apply error visible when the subsequent refresh succeeds', async () => {
    const { api, dialog } = await openAlignment();
    api.alignmentApply.mockRejectedValueOnce(new Error('apply failed'));
    const apply = dialog.getByRole<HTMLButtonElement>('button', { name: `${key}.apply` });
    const reads = api.alignmentPlan.mock.calls.length;
    fireEvent.click(apply);
    expect((await dialog.findByRole('alert')).textContent).toBe(`${key}.error`);
    await waitFor(() => expect(apply.disabled).toBe(false));
    expect(api.alignmentPlan).toHaveBeenCalledTimes(reads + 1);
    expect(dialog.getByRole('alert').textContent).toBe(`${key}.error`);
    expect(dialog.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
  });
});


describe('alignment destination source display', () => {
  const device = 'MBP-DemoUser (9)';
  const deviceId = 'fixture-device';
  const remote = { source: 'remote', providerId: 'openai', model: 'gpt-6.2-sol', agentDeviceId: deviceId };
  const api = { ...remote, source: 'remote-api', providerId: 'openai-api' };
  const sourceLabels = new Map([['local', 'OpenAI · user@example.com'], ['remote', `OpenAI · ${device}`], ['remote-api', `OpenAI API · ${device}`]]);
  const sourceDisplay = new Map([
    ['local', { title: 'user@example.com' }], ['remote', { title: 'OpenAI', detail: device }],
    ['remote-api', { title: 'OpenAI API', detail: device }],
  ]);
  const index = { ...localProviderTaskIndex([], '', null), deviceNames: new Map([[deviceId, device]]) };
  const proposed = { ...task, source: 'local', destination: remote };
  const pending = { ...task, sessionId: 'second', title: 'Second task', planId: 'pending', destination: api };
  const renderedPlan: ModelGroupAlignmentPlanView = { ...plan, details: {
    ...plan.details!, proposed: [proposed], pending: [pending],
    sources: ['local', 'remote', 'remote-api'].map(key => ({ key, actual: 1, target: 1, projected: 1 })),
  } };

  it('shows the changed model and the same model for distinct sources on one device', async () => {
    await openAlignment({ sourceLabels, sourceDisplay, taskRouteIndex: index }, {
      ...renderedPlan, details: { ...renderedPlan.details!, pending: [{ ...pending, model: api.model }] },
    });
    const cards = document.querySelector('[data-alignment-source-changes]')!;
    expect(within(cards as HTMLElement).getByText('user@example.com').getAttribute('title')).toBe('OpenAI · user@example.com');
    expect(cards.querySelectorAll('li')[0]?.textContent).not.toContain('OpenAI');
    const planned = document.querySelector('[data-provider-task-planned-target]')!;
    const next = document.querySelector('[data-provider-task-next-turn="pendingSwitch"]')!;
    expect(within(planned as HTMLElement).getByText(/GPT-6.2 Sol · OpenAI/)).toBeTruthy();
    expect(within(next as HTMLElement).getByText(/GPT-6.2 Sol · OpenAI API/)).toBeTruthy();
    expect(within(planned as HTMLElement).getByText(device)).toBeTruthy();
    expect(within(next as HTMLElement).getByText(device)).toBeTruthy();
    expect(planned.getAttribute('title')).toBe(`GPT-6.2 Sol · OpenAI · ${device}`);
    expect(next.getAttribute('title')).toBe(`GPT-6.2 Sol · OpenAI API · ${device}`);
  });

  it('omits a blank destination model without a leading separator', async () => {
    await openAlignment({ sourceLabels, sourceDisplay, taskRouteIndex: index }, {
      ...renderedPlan, details: { ...renderedPlan.details!, proposed: [{ ...proposed, destination: { ...remote, model: '  ' } }] },
    });
    const target = document.querySelector('[data-provider-task-planned-target]')!;
    expect(within(target as HTMLElement).getByText('OpenAI', { exact: true })).toBeTruthy();
    expect(target.getAttribute('title')).toBe(`OpenAI · ${device}`);
  });

  it('uses the recorded source for an unlisted retiring destination and keeps its count together', async () => {
    const recordedIndex = { ...index, sourceLabels: new Map([[modelGroupSourceKey(remote), `OpenAI · ${device}`]]) };
    await openAlignment({ taskRouteIndex: recordedIndex }, {
      ...renderedPlan, details: { ...renderedPlan.details!, proposed: [{ ...proposed, fromDisabledSource: true }], pending: [] },
    });
    const target = document.querySelector('[data-provider-task-planned-target]')!;
    expect(within(target as HTMLElement).getByText(/GPT-6.2 Sol · OpenAI/)).toBeTruthy();
    expect(within(target as HTMLElement).getByText(device)).toBeTruthy();
    expect(document.querySelector('[data-alignment-retiring-summary]')?.textContent).toBe(`OpenAI · ${device}（1\u00a0个）`);
  });
});
