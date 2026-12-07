// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { initialDownloadProgress } from '../../../shared/downloadProgress';
import type { ReactNode } from 'react';
import { REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';
import { HOST_UI_POSITIONS, type GhostHostUi, type GhostHostUiSetting } from '@cindy/plugin-protocol';

import { evaluateGhostInstallConsent, type GhostInstallConsentRequest } from '../../../shared/ghostInstallConsent';
import { GhostInstallConsentContent, GhostInstallConsentHost } from '../GhostInstallConsentHost';
import { GhostConfirmDialogHost } from '../GhostConfirmDialogHost';
import {
  TaskPluginRecommendationCard, TaskPluginRecommendationContext, TaskPluginRecommendationSlot, useTaskPluginRecommendations,
} from '@/components/chat/TaskPluginRecommendationCard';
import { PLUGIN_TASK_RECOMMENDATIONS_COLLECTION, type TaskPluginRecommendationBatch } from '../../../shared/pluginMarket';
import { ghostPermissionProjectionKey, ghostHostUiPermissionItems, ghostPermissionItems, type GhostManifest } from '../../../shared/ghost';

const mocks = vi.hoisted(() => ({ confirm: vi.fn(), confirmThree: vi.fn(), toastError: vi.fn() }));

vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError } }));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm, confirmThree: mocks.confirmThree }),
  useOptionalConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  const { createInstance } = await import('i18next');
  const { default: common } = await import('../../i18n/locales/en/common.json');
  const localized = createInstance();
  await localized.init({ lng: 'en', interpolation: { escapeValue: false }, resources: { en: { translation: common } } });
  return ({
  ...actual,
  useTranslation: () => ({
    i18n: localized,
    t: (key: string, args?: Record<string, unknown>) =>
      (key.startsWith('settings.ghosts.perm.hostUi.') || key.startsWith('settings.ghosts.installConsent.permissionGroups.') ||
        key.startsWith('settings.ghosts.installConsent.riskConsequences.') || key === 'settings.ghosts.perm.itemCount' ||
        key === 'settings.ghosts.perm.networkHosts') ? localized.t(key, args) :
        args && Object.keys(args).length > 0 ? `${key}:${JSON.stringify(args)}` : key,
  }),
  });
});

function openFullPermissions() {
  const summary = screen.getByText('settings.ghosts.detail.permissionsTitle').closest('summary')!;
  if (!summary.closest('details')?.open) fireEvent.click(summary);
}

type Push = (payload: GhostInstallConsentRequest, ownerStamp?: unknown) => void;

const HOST = {
  key: 'network:host:upload.weather.test',
  kind: 'network' as const,
  labelKey: 'networkHost',
  labelArgs: { host: 'upload.weather.test' },
};

// Use the real manifest projection so new supported fields cannot disappear in copy.
function hostPermissionText(host: GhostHostUi, subject: string): string {
  const manifest: GhostManifest = { schemaVersion: 3, id: 'board', name: 'Board', version: '1', kind: 'chip', entry: 'main.js',
    tools: [{ name: 'refresh', description: 'Refresh items' }],
    mcpApps: { ui: { resources: [{ uri: 'ui://board', file: 'page.html' }], tools: {} },
      host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'global' }], ...host } } };
  const projection = ghostHostUiPermissionItems(manifest).map(ghostPermissionProjectionKey);
  const item = ghostHostUiPermissionItems(manifest).find(permission => permission.detailArgs?.subject === subject);
  expect(item).toBeDefined();
  const before = JSON.stringify(item);
  const view = render(<GhostInstallConsentContent facts={{ kind: 'install', ghostId: 'board', name: 'Board', version: '1', permissions: [item!] }} />);
  openFullPermissions();
  const text = view.container.textContent ?? '';
  expect(text).not.toContain(subject);
  expect(text).not.toMatch(/\{"|perm\.hostUi\./);
  expect(JSON.stringify(item)).toBe(before);
  expect(ghostHostUiPermissionItems(manifest).map(ghostPermissionProjectionKey)).toEqual(projection);
  view.unmount();
  return text;
}

function RemoteTaskRecommendations({ batch }: { batch: TaskPluginRecommendationBatch }) {
  const context = useTaskPluginRecommendations(batch.taskId, 'task-host');
  return <TaskPluginRecommendationContext.Provider value={{ ...context, batch }}>
    <TaskPluginRecommendationSlot messageClientId="first" />
    <TaskPluginRecommendationSlot messageClientId="second" />
  </TaskPluginRecommendationContext.Provider>;
}

describe('GhostInstallConsentHost', () => {
  let push: Push | undefined;
  let dismiss: ((payload: { requestId: string }) => void) | undefined;
  const resolveInstallConsent = vi.fn();

  beforeEach(() => {
    mocks.confirm.mockReset().mockResolvedValue(true);
    resolveInstallConsent.mockReset().mockResolvedValue({ handled: true });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      ghosts: {
        onInstallConsentRequest: (callback: Push) => {
          push = callback;
          return () => {};
        },
        onInstallConsentDismissed: (callback: typeof dismiss) => {
          dismiss = callback;
          return () => {};
        },
        resolveInstallConsent,
      },
    };
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  // DOM, real task card and consent host. Candidate selection must go through
  // existing confirmation once and leave the parent task in place after either answer.
  it('lets the user choose a recommendation, cancel, and then install without leaving the task', async () => {
    const items = [
      { pluginId: 'provider-a', releaseId: 'one', name: 'Provider A' },
      { pluginId: 'provider-b', releaseId: 'two', name: 'Provider B' },
    ];
    let answer: ((value: boolean) => void) | undefined;
    mocks.confirm.mockImplementation(() => new Promise<boolean>(resolve => { answer = resolve; }));
    let complete: ((value: boolean) => void) | undefined;
    const install = vi.fn(() => new Promise<void>((resolve, reject) => {
      complete = allowed => allowed ? resolve() : reject(new Error('[MUTATION_CANCELLED] declined'));
      push?.({ requestId: 'card-install', initiator: 'user', origin: 'market',
        facts: { kind: 'install', ghostId: 'provider-b', name: 'Provider B', version: '2', permissions: [] } });
    }));
    resolveInstallConsent.mockImplementation(async (_id, allowed) => {
      complete?.(allowed);
      return { handled: true };
    });
    Object.assign(window.electronAPI, { pluginMarket: { install } });

    render(<main aria-label="Original task"><GhostInstallConsentHost />
      <TaskPluginRecommendationCard items={items} mute={vi.fn()} /></main>);
    const card = within(screen.getByRole('main', { name: 'Original task' }));
    const provider = card.getByRole('button', { name: 'chat.pluginRecommendation.install:{"name":"Provider B"}' });
    expect(install).not.toHaveBeenCalled();
    fireEvent.click(provider);
    fireEvent.click(provider);
    expect(install).toHaveBeenCalledExactlyOnceWith('provider-b', {
      expectedReleaseId: 'two', allowSourceReplacement: false, installSource: 'task_scene_recommendation',
    });
    const { content } = mocks.confirm.mock.calls[0][0];
    expect(content).toBeTruthy();
    await act(async () => { answer?.(false); });
    expect(resolveInstallConsent).toHaveBeenLastCalledWith('card-install', false);
    expect((provider as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(provider);
    await act(async () => { answer?.(true); });
    expect(resolveInstallConsent).toHaveBeenLastCalledWith('card-install', true);
    expect(card.getByText('chat.pluginRecommendation.installed')).toBeTruthy();
  });

  it.each([
    ['PRECONDITION_FAILED', 'stateChanged', true],
    ['GHOST_DOWNLOAD_FAILED', 'downloadFailed', false],
  ])('handles a task recommendation installation failure (%s)', async (code, errorKey, disabled) => {
    const install = vi.fn().mockRejectedValue(new Error(`[${code}] install failed`));
    Object.assign(window.electronAPI, { pluginMarket: { install } });
    render(<TaskPluginRecommendationCard items={[{ name: 'Board', pluginId: 'board', releaseId: 'release' }]} mute={vi.fn()} />);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'chat.pluginRecommendation.install:{"name":"Board"}' });
    fireEvent.click(button);
    await screen.findByText(`settings.ghosts.market.errors.${errorKey}`);
    expect(button.disabled).toBe(disabled);
  });

  it('shows named icon actions and hides only the candidate the user mutes', async () => {
    const install = vi.fn();
    const mute = vi.fn().mockResolvedValue(undefined);
    Object.assign(window.electronAPI, { pluginMarket: { install } });
    render(<TaskPluginRecommendationCard items={[
      { name: 'Board', pluginId: 'board', releaseId: 'one' },
      { name: 'Notes', pluginId: 'notes', releaseId: 'two' },
    ]} mute={mute} />);

    const board = within(screen.getAllByRole('listitem')[0]);
    const installButton = board.getByRole('button', { name: 'chat.pluginRecommendation.install:{"name":"Board"}' });
    const muteButton = board.getByRole('button', { name: 'chat.pluginRecommendation.muteNamed:{"name":"Board"}' });
    expect(installButton.textContent).toBe('');
    expect(muteButton.textContent).toBe('');
    expect(board.queryByRole('link')).toBeNull();
    fireEvent.click(muteButton);

    await waitFor(() => expect(screen.queryByText('Board')).toBeNull());
    expect(screen.getByText('Notes')).toBeTruthy();
    expect(mute).toHaveBeenCalledExactlyOnceWith('board');
    expect(install).not.toHaveBeenCalled();
  });

  it('drops a late task recommendation when the visible task changes devices', async () => {
    setDataOwnerGeneration('local');
    let resolve: ((batch: TaskPluginRecommendationBatch) => void) | undefined;
    const taskRecommendations = vi.fn(() => new Promise<TaskPluginRecommendationBatch>(done => { resolve = done; }));
    Object.assign(window.electronAPI, { pluginMarket: { taskRecommendations, onTaskRecommendationsChanged: () => () => {} } });
    function Task({ taskId }: { taskId?: string }) {
      const { batch } = useTaskPluginRecommendations(taskId);
      return batch ? <TaskPluginRecommendationCard items={batch.items} mute={vi.fn()} /> : null;
    }
    try {
      const view = render(<Task taskId="local-task" />);
      view.rerender(<Task />);
      await act(async () => { resolve?.({
        taskId: 'local-task', messageClientId: 'old-message',
        items: [{ pluginId: 'old-plugin', name: 'Previous device plugin', releaseId: 'old-release' }],
      }); });
      expect(taskRecommendations).toHaveBeenCalledExactlyOnceWith('local-task');
      expect(screen.queryByText('Previous device plugin')).toBeNull();
    } finally {
      cleanup();
      setDataOwnerGeneration(null);
    }
  });

  it('reads the remote task recommendation again when its device reconnects', async () => {
    setDataOwnerGeneration('local');
    let presence: ((snapshot: DeviceLinkPresenceSnapshot) => void) | undefined;
    const invoke = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      effects: [],
      result: { taskId: 'task', messageClientId: 'message',
        items: [{ pluginId: `c${'a'.repeat(24)}`, name: 'Recovered Board', releaseId: 'release' }] },
    });
    Object.assign(window.electronAPI, { deviceLink: {
      invoke,
      onRemotePush: () => () => {},
      onStatusChanged: () => () => {},
      onPresenceChanged: (callback: typeof presence) => { presence = callback; return () => {}; },
    } });
    function Task() {
      const { batch } = useTaskPluginRecommendations('task', 'task-host');
      return batch ? <TaskPluginRecommendationCard items={batch.items} mute={vi.fn()} /> : null;
    }
    const connected: DeviceLinkPresenceSnapshot = {
      deviceId: 'task-host', deviceName: 'Task host', platform: 'darwin', appVersion: '1.0.0',
      online: true, lastSeenAt: 1, remoteControlEnabled: true, busy: false,
    };
    try {
      render(<Task />);
      await act(async () => { presence?.({ ...connected, deviceId: 'another-host' }); });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('Recovered Board')).toBeNull();

      await act(async () => { presence?.(connected); });
      expect(screen.getByText('Recovered Board')).toBeTruthy();
      await act(async () => { presence?.({ ...connected, busy: true }); });
      expect(invoke.mock.calls.map(([device]) => device)).toEqual(['task-host', 'task-host']);
    } finally {
      cleanup();
      setDataOwnerGeneration(null);
    }
  });

  // Mounted hidden tasks share the Device Link channel. Keep their card invalidations
  // pending until both visibility gates are open (engineering conventions §8.3).
  it('coalesces remote recommendation invalidations while the task view or window is hidden', async () => {
    setDataOwnerGeneration('local');
    let windowHidden: ((hidden: boolean) => void) | undefined;
    let push: Parameters<typeof window.electronAPI.deviceLink.onRemotePush>[0] | undefined;
    let reopened: ((event: { deviceId: string }) => void) | undefined;
    const invoke = vi.fn().mockResolvedValue({ effects: [], result: null });
    const collectionId = PLUGIN_TASK_RECOMMENDATIONS_COLLECTION;
    const change = {
      deviceId: 'task-host', channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: { collectionId, resourceRefs: [{ collectionId, kind: 'task', id: 'task' }] },
    };
    Object.assign(window.electronAPI, {
      onWindowHiddenChange: (callback: typeof windowHidden) => { windowHidden = callback; return () => {}; },
      deviceLink: {
        invoke,
        onRemotePush: (callback: typeof push) => { push = callback; return () => {}; },
        onPeerLinkReopened: (callback: typeof reopened) => { reopened = callback; return () => {}; },
        onPresenceChanged: () => () => {},
        onStatusChanged: () => () => {},
      },
    });
    function Task({ viewVisible }: { viewVisible: boolean }) {
      const { batch } = useTaskPluginRecommendations('task', 'task-host', viewVisible);
      return batch?.items[0]?.name ?? null;
    }
    try {
      const view = render(<Task viewVisible={false} />);
      expect(invoke).not.toHaveBeenCalled();
      act(() => windowHidden?.(true));
      view.rerender(<Task viewVisible />);
      expect(invoke).not.toHaveBeenCalled();
      await act(async () => windowHidden?.(false));
      expect(invoke).toHaveBeenCalledTimes(1);

      view.rerender(<Task viewVisible={false} />);
      await act(async () => {
        push?.(change);
        push?.(change);
        reopened?.({ deviceId: 'task-host' });
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      act(() => windowHidden?.(true));
      view.rerender(<Task viewVisible />);
      await act(async () => push?.(change));
      expect(invoke).toHaveBeenCalledTimes(1);

      invoke.mockResolvedValue({ effects: [], result: {
        taskId: 'task', messageClientId: 'message',
        items: [{ pluginId: `c${'a'.repeat(24)}`, name: 'Recovered Board', releaseId: 'release' }],
      } });
      await act(async () => windowHidden?.(false));
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(screen.getByText('Recovered Board')).toBeTruthy();

      await act(async () => push?.(change));
      expect(invoke).toHaveBeenCalledTimes(3);
      act(() => windowHidden?.(true));
      await act(async () => windowHidden?.(false));
      expect(invoke).toHaveBeenCalledTimes(3);
    } finally {
      cleanup();
      setDataOwnerGeneration(null);
    }
  });

  // Matching remote pushes during a pending read must not occupy more Device Link slots.
  it.each(['visible', 'hidden', 'unmounted'] as const)('coalesces in-flight recommendation refreshes when the task is %s', async (state) => {
    setDataOwnerGeneration('local');
    let push: Parameters<typeof window.electronAPI.deviceLink.onRemotePush>[0] | undefined;
    const replies: Array<(response: { effects: []; result: TaskPluginRecommendationBatch }) => void> = [];
    const invoke = vi.fn(() => new Promise<{ effects: []; result: TaskPluginRecommendationBatch }>(resolve => replies.push(resolve)));
    const collectionId = PLUGIN_TASK_RECOMMENDATIONS_COLLECTION;
    const change = {
      deviceId: 'task-host', channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: { collectionId, resourceRefs: [{ collectionId, kind: 'task', id: 'task' }] },
    };
    Object.assign(window.electronAPI, { deviceLink: {
      invoke,
      onRemotePush: (callback: typeof push) => { push = callback; return () => {}; },
      onPresenceChanged: () => () => {},
      onStatusChanged: () => () => {},
    } });
    function Task({ viewVisible }: { viewVisible: boolean }) {
      const { batch } = useTaskPluginRecommendations('task', 'task-host', viewVisible);
      return batch?.items[0]?.name ?? null;
    }
    const result = (name: string): { effects: []; result: TaskPluginRecommendationBatch } => ({ effects: [], result: {
      taskId: 'task', messageClientId: 'message',
      items: [{ pluginId: `c${'a'.repeat(24)}`, name, releaseId: 'release' }],
    } });
    try {
      const view = render(<Task viewVisible />);
      expect(invoke).toHaveBeenCalledTimes(1);
      act(() => { push?.(change); push?.(change); push?.(change); });
      expect(invoke).toHaveBeenCalledTimes(1);
      if (state === 'hidden') view.rerender(<Task viewVisible={false} />);
      if (state === 'unmounted') view.unmount();

      await act(async () => replies[0](result('Stale Board')));
      expect(screen.queryByText('Stale Board')).toBeNull();
      expect(invoke).toHaveBeenCalledTimes(state === 'visible' ? 2 : 1);
      if (state === 'unmounted') return;
      if (state === 'hidden') view.rerender(<Task viewVisible />);
      expect(invoke).toHaveBeenCalledTimes(2);
      await act(async () => replies[1](result('Current Board')));
      expect(screen.getByText('Current Board')).toBeTruthy();
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      setDataOwnerGeneration(null);
    }
  });

  it('installs on the displayed owner-linked computer through its existing confirmation receipt', async () => {
    let operationId: string | undefined;
    const localInstall = vi.fn();
    const invoke = vi.fn(async (_device: string, _channel: string, args: Array<{ actionId: string; input: Record<string, unknown> }>) => {
      const [{ actionId, input }] = args;
      if (actionId === 'management:ui-consent') throw new Error('[UNSUPPORTED_CAPABILITY] Page consent unavailable');
      if (actionId === 'management:snapshot') throw new Error('[INVALID_PARAMS] Capability read unavailable');
      if (actionId === 'management:begin') {
        operationId = input.operationId as string;
        expect(input).toMatchObject({ pluginId: 'board', expectedReleaseId: 'release', kind: 'install' });
        expect(input).not.toHaveProperty('uiConsentVersion');
        expect(input).not.toHaveProperty('installSource');
        return { result: { operationId, phase: 'confirmation', consent: { requestId: 'on-host', initiator: 'user', origin: 'market',
          facts: { kind: 'install', ghostId: 'board', name: 'Board', version: '1', permissions: [] } } } };
      }
      expect(actionId).toBe('management:answer');
      expect(input).toEqual({ operationId, requestId: 'on-host', confirmed: true });
      return { result: { operationId, phase: 'succeeded' } };
    });
    Object.assign(window.electronAPI, { deviceLink: { invoke }, pluginMarket: { install: localInstall } });
    setDataOwnerGeneration('local');
    try {
      render(<RemoteTaskRecommendations batch={{
        taskId: 'task', messageClientId: 'first', items: [{ name: 'Board', pluginId: 'board', releaseId: 'release' }],
      }} />);
      fireEvent.click(screen.getByRole('button', { name: 'chat.pluginRecommendation.install:{"name":"Board"}' }));
      await screen.findByText('chat.pluginRecommendation.installed');
      expect(invoke.mock.calls.map(([device, , [request]]) => [device, request.actionId])).toEqual([
        ['task-host', 'management:ui-consent'], ['task-host', 'management:snapshot'],
        ['task-host', 'management:begin'], ['task-host', 'management:answer'],
      ]);
      expect(invoke.mock.calls[1][2][0].input).toEqual({ read: 'capabilities' });
      expect(mocks.confirm).toHaveBeenCalledOnce();
      expect(localInstall).not.toHaveBeenCalled();
    } finally {
      cleanup();
      setDataOwnerGeneration(null);
    }
  });

  // #15138 / 4793420861, unit: the real per-message slots receive a second batch
  // while the first plugin is awaiting confirmation. The existing install test
  // has one batch, so it cannot catch a spurious cancel sent to the task device.
  it.each(['answer', 'cancel'] as const)('keeps a remote install across recommendation replacement until %s', async action => {
    let approve: ((value: boolean) => void) | undefined;
    mocks.confirm.mockImplementation((_options, signal: AbortSignal) => new Promise<boolean>(resolve => {
      approve = resolve;
      signal.addEventListener('abort', () => resolve(false), { once: true });
    }));
    const invoke = vi.fn(async (_device: string, _channel: string, args: Array<{ actionId: string; input: Record<string, unknown> }>) => {
      const [{ actionId, input }] = args;
      if (actionId === 'management:ui-consent') return { result: { version: 1 } };
      if (actionId === 'management:snapshot') return { result: { installSource: true } };
      const { operationId } = input;
      if (actionId === 'management:begin') return { result: { operationId, phase: 'confirmation', consent: {
        requestId: 'on-host', initiator: 'user', origin: 'market',
        facts: { kind: 'install', ghostId: 'board', name: 'Board', version: '1', permissions: [] },
      } } };
      return { result: { operationId, phase: actionId === 'management:answer' ? 'succeeded' : 'cancelled' } };
    });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const task = (messageClientId: string, pluginId: string, name: string) => <RemoteTaskRecommendations batch={{
      taskId: 'task', messageClientId, items: [{ pluginId, name, releaseId: 'release' }],
    }} />;
    setDataOwnerGeneration('local');
    try {
      const view = render(task('first', 'board', 'Board'));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'chat.pluginRecommendation.install:{"name":"Board"}' }));
      });
      expect(mocks.confirm).toHaveBeenCalledOnce();

      await act(async () => view.rerender(task('second', 'notes', 'Notes')));
      expect(screen.queryByText('Board')).toBeNull();
      expect(screen.getByText('Notes')).toBeTruthy();
      const installActions = ['management:ui-consent', 'management:snapshot', 'management:begin'];
      expect(invoke.mock.calls.map(([, , [request]]) => request.actionId)).toEqual(installActions);
      expect(invoke.mock.calls[1][2][0].input).toEqual({ read: 'capabilities' });
      const begin = invoke.mock.calls[2][2][0].input;
      expect(begin.installSource).toBe('task_scene_recommendation');

      await act(async () => {
        if (action === 'answer') approve?.(true);
        else view.unmount();
      });
      const { operationId } = begin;
      expect(invoke.mock.calls.map(([, , [request]]) => request.actionId)).toEqual([...installActions, `management:${action}`]);
      expect(invoke.mock.calls[3][0]).toBe('task-host');
      expect(invoke.mock.calls[3][2][0].input).toEqual(action === 'answer'
        ? { operationId, requestId: 'on-host', confirmed: true } : { operationId });
    } finally {
      cleanup();
      setDataOwnerGeneration(null);
    }
  });

  // Neither pre-install read may start a write after the task is closed.
  it('ignores pre-install capabilities returned after the task is closed', async () => {
    const replies = new Map<string, (value: unknown) => void>();
    const invoke = vi.fn((_device: string, _channel: string, [{ actionId }]: Array<{ actionId: string }>) =>
      new Promise<unknown>(resolve => { replies.set(actionId, resolve); }));
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    setDataOwnerGeneration('local');
    try {
      const view = render(<RemoteTaskRecommendations batch={{
        taskId: 'task', messageClientId: 'first', items: [{ name: 'Board', pluginId: 'board', releaseId: 'release' }],
      }} />);
      fireEvent.click(screen.getByRole('button', { name: 'chat.pluginRecommendation.install:{"name":"Board"}' }));
      const readActions = ['management:ui-consent', 'management:snapshot'];
      expect(invoke.mock.calls.map(([, , [request]]) => request.actionId)).toEqual(readActions);
      view.unmount();
      await act(async () => {
        replies.get('management:ui-consent')!({ result: { version: 1, uiCapabilityApproval: true } });
        replies.get('management:snapshot')!({ result: { installSource: true } });
      });
      expect(invoke.mock.calls.map(([, , [request]]) => request.actionId)).toEqual(readActions);
      expect(mocks.confirm).not.toHaveBeenCalled();
    } finally {
      cleanup();
      setDataOwnerGeneration(null);
    }
  });

  it('shows failure of a scheduled update only for the current desktop owner', () => {
    type Listener = Parameters<typeof window.electronAPI.pluginMarket.onInstallProgress>[0];
    let listener: Listener | undefined;
    const unsubscribe = vi.fn();
    const onInstallProgress = (callback: Listener) => {
      listener = callback;
      return unsubscribe;
    };
    Object.assign(window.electronAPI, { pluginMarket: { onInstallProgress } });
    mocks.toastError.mockClear();
    setDataOwnerGeneration('owner', 3);
    try {
      const view = render(<GhostInstallConsentHost />);
      const push = { pluginId: 'demo', download: initialDownloadProgress('failed'), deferredFailurePluginName: 'Demo' };
      listener?.(push);
      listener?.(push, { dataOwnerId: 'owner', ownerGeneration: 2 });
      listener?.({ pluginId: 'other', download: push.download }, { dataOwnerId: 'owner', ownerGeneration: 3 });
      expect(mocks.toastError).not.toHaveBeenCalled();
      listener?.(push, { dataOwnerId: 'owner', ownerGeneration: 3 });
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith('settings.ghosts.toast.scheduledUpdateFailed:{"name":"Demo"}');
      view.unmount();
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally {
      ownerTesting.reset();
    }
  });

  // Node Host can retract a dialog when its controller disconnects or plugin
  // stops. A late UI promise must answer false, even after it yielded true.
  it('retracts a pending Host tool dialog and rejects a late affirmative UI result', async () => {
    let request: Parameters<typeof window.electronAPI.ghosts.onConfirmRequest>[0] | undefined;
    let dismiss: ((payload: { requestId: string }) => void) | undefined;
    let finish: ((value: boolean) => void) | undefined;
    const resolveConfirm = vi.fn(async () => ({ handled: false }));
    const unsubscribeDismiss = vi.fn();
    const subscribeDismiss = vi.fn((callback: typeof dismiss) => { dismiss = callback; return unsubscribeDismiss; });
    const subscribeConnection = vi.fn();
    Object.assign(window.electronAPI, { hostConnection: { client: 'desktop', onStateChanged: subscribeConnection, retry() {} } });
    Object.assign(window.electronAPI.ghosts, {
      onConfirmRequest: (callback: typeof request) => { request = callback; return () => {}; },
      onConfirmDismissed: subscribeDismiss,
      resolveConfirm,
    });
    mocks.confirm.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    render(<GhostConfirmDialogHost />);
    // Performance regression: mounting the app without any dialog must not add
    // the new dismissal subscription. Keep it only for an actual pending answer.
    expect(subscribeDismiss).not.toHaveBeenCalled();
    await act(async () => request?.({ requestId: 'command', ghostId: 'demo', ghostName: 'Demo',
      body: 'Run terminal_start', confirmText: null, cancelText: null, danger: false }));
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(subscribeDismiss).toHaveBeenCalledOnce();
    expect(subscribeConnection).not.toHaveBeenCalled();
    const signal = mocks.confirm.mock.calls[0][1] as AbortSignal;
    await act(async () => { dismiss?.({ requestId: 'command' }); finish?.(true); });
    expect(signal.aborted).toBe(true);
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('command', false));
    expect(unsubscribeDismiss).toHaveBeenCalledOnce();
  });

  // #9825 / 4560074079: a disconnected browser cannot receive the Host's
  // dismissal. Existing dismissal tests miss this. Unit: real dialog hosts,
  // two pending requests (visible/queued), late answers and a fresh connection.
  it.each(['operation', 'permission'] as const)('cancels browser %s dialogs on disconnect without retaining idle observers', async kind => {
    type ConnectionListener = Parameters<NonNullable<typeof window.electronAPI.hostConnection>['onStateChanged']>[0];
    let connection: ConnectionListener | undefined;
    const unsubscribe = vi.fn(() => { connection = undefined; });
    const subscribe = vi.fn((listener: ConnectionListener) => {
      connection = listener;
      listener({ status: 'connected', connection: 1, recovery: 0 });
      return unsubscribe;
    });
    Object.assign(window.electronAPI, { hostConnection: { client: 'browser', onStateChanged: subscribe, retry() {} } });
    let operation: Parameters<typeof window.electronAPI.ghosts.onConfirmRequest>[0] | undefined;
    const resolveConfirm = vi.fn(async () => ({ handled: false }));
    Object.assign(window.electronAPI.ghosts, {
      onConfirmRequest: (listener: typeof operation) => { operation = listener; return () => {}; },
      onConfirmDismissed: () => () => {}, resolveConfirm,
    });
    const finishes: Array<(answer: boolean) => void> = [];
    mocks.confirm.mockImplementation(() => new Promise<boolean>(resolve => { finishes.push(resolve); }));
    render(kind === 'operation' ? <GhostConfirmDialogHost /> : <GhostInstallConsentHost />);
    expect(subscribe).not.toHaveBeenCalled();
    const request = (requestId: string) => kind === 'operation'
      ? operation?.({ requestId, ghostId: 'demo', ghostName: 'Demo', body: 'Run', confirmText: null, cancelText: null, danger: false })
      : push?.({ requestId, initiator: 'user', origin: 'local-file',
        facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '1', permissions: [] } });
    await act(async () => { request('visible'); request('queued'); });
    const signals = mocks.confirm.mock.calls.map(call => call[1] as AbortSignal);
    expect(signals).toHaveLength(2);
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    await act(async () => { connection?.({ status: 'disconnected', connection: 1, recovery: 0 }); });
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(subscribe).toHaveBeenCalledOnce();
    await act(async () => { for (const finish of finishes) finish(true); });
    const resolve = kind === 'operation' ? resolveConfirm : resolveInstallConsent;
    expect(resolve.mock.calls).toEqual([['visible', false], ['queued', false]]);
    expect(unsubscribe).toHaveBeenCalledOnce();
    await act(async () => { request('fresh'); finishes.at(-1)?.(true); });
    expect(resolve).toHaveBeenLastCalledWith('fresh', true);
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['custom-market', undefined, 'settings.ghosts.installConsent.customMarketSourceNotice'],
    ['local-file', undefined, 'settings.ghosts.installConsent.localFileSourceNotice'],
    ['market', true, 'settings.ghosts.market.communityDisclaimer'],
    ['market', undefined, null],
    ['forge', undefined, null],
  ] as const)('shows only the relevant %s source notice (community: %s) above permissions', async (origin, communityMarket, key) => {
    render(<GhostInstallConsentHost />);
    await act(async () => push?.({
      requestId: origin, initiator: 'user', origin, communityMarket,
      facts: { kind: 'install', ghostId: 'demo', name: 'Demo', version: '1', permissions: [HOST] },
    }));
    const { content } = mocks.confirm.mock.calls[0][0];
    const view = render(content);
    openFullPermissions();
    const permissions = screen.getByRole('heading', {
      name: /^settings\.ghosts\.installConsent\.grantsTitle\s*1 total$/,
    });
    const notices = view.queryAllByText(/settings\.ghosts\.(installConsent\..*SourceNotice|market\.communityDisclaimer)/);
    expect(notices.map(notice => notice.textContent)).toEqual(key ? [key] : []);
    if (notices[0]) {
      expect(notices[0].compareDocumentPosition(permissions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  // #9496 exposed protocol subjects/JSON in consent. Existing tests only cover
  // ordinary permissions. Unit: render real consent with one host declaration;
  // presentation must change without mutating the exact approval projection.
  it('explains host permissions without exposing or changing approval subjects', () => {
    const manifest: GhostManifest = { schemaVersion: 3, id: 'board', name: 'Board', version: '1', kind: 'chip', entry: 'main.js',
      tools: [], mcpApps: { ui: { resources: [{ uri: 'ui://board', file: 'page.html' }], tools: {} },
        host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'task' }],
          contributions: [{ id: 'review', title: 'Review', position: 'message.actions', view: 'board' }],
          capabilities: ['draft'] } } };
    const before = ghostHostUiPermissionItems(manifest).map(ghostPermissionProjectionKey);
    expect(before).toContain(JSON.stringify(['ui:host:capability:draft', 'panel', 'uiHost', [], null,
      'uiHostAccess', [['access', 'draft'], ['subject', 'capability:draft']]]));
    const view = render(<GhostInstallConsentContent facts={{ kind: 'install', ghostId: 'board', name: 'Board',
      version: '1', permissions: ghostHostUiPermissionItems(manifest) }} />);
    openFullPermissions();
    expect(screen.getByText('Read and edit the message draft')).toBeTruthy();
    expect(view.container.textContent).toContain('message action bar');
    expect(view.container.textContent).not.toMatch(/capability:|contribution:|\{"|"position"/);
    expect(ghostHostUiPermissionItems(manifest).map(ghostPermissionProjectionKey)).toEqual(before);
  });

  it.each(['install', 'update'] as const)('groups interface permissions and keeps exact details available on %s', kind => {
    const manifest: GhostManifest = {
      schemaVersion: 3, id: 'board', name: 'Board', version: '2', kind: 'chip', entry: 'main.js',
      tools: [{ name: 'read_prompt', description: 'Read a saved prompt' }],
      network: { hosts: ['board.example'] }, mcpApps: {
        ui: { resources: [{ uri: 'ui://board', file: 'page.html', csp: { connectDomains: ['https://board.example'] } }],
          tools: { read_prompt: { visibility: ['app'] } } },
        host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'task' }],
          contributions: [{ id: 'append', title: 'Add prompt', position: 'composer.header', composerAction: 'inline', view: 'board' }],
          capabilities: ['draft'] },
      },
    };
    const items = ghostPermissionItems(manifest).filter(item => item.key.startsWith('ui:'));
    const ui = { conversationPage: false, inlineButtons: [{ id: 'append', position: 'composer.header' as const }], backingViews: ['board'] };
    const base = { ghostId: 'board', name: 'Board', version: '2',
      uiPresentation: { next: ui, previous: { ...ui, conversationPage: true } } };
    render(<GhostInstallConsentContent facts={kind === 'install'
      ? { ...base, kind, permissions: items }
      : { ...base, kind, previousVersion: '1', added: items, removed: items.filter(item => item.key === 'ui:pages'),
        unchangedCount: 0, builtinOauthClientChanged: false }} />);
    openFullPermissions();
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(kind === 'install' ? 1 : 2);
    expect(within(rows[0]!).getByText('Read and edit the message draft')).toBeTruthy();
    expect(rows[0]!.textContent).toContain('Show a button in the area above the input box');
    const details = rows[0]!.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('read_prompt');
    expect(details.textContent).toContain('ui://board');
    expect(rows[0]!.querySelector('p')?.textContent).toBe('settings.ghosts.perm.uiHost');
    expect(rows[0]!.textContent).toContain('https://board.example');
    if (kind === 'update') expect(rows[1]!.querySelector('p')?.textContent).toBe('settings.ghosts.perm.mcpUi');
  });

  it.each([
    ['capability:context', 'context', 'Read the current task and selected text'],
    ['contribution:header', '{"position":"composer.header","kind":"button","tool":"refresh"}', 'Show a button in the area above the input box'],
    ['capability:appearance', 'appearance', 'Change the declared appearance settings'],
    ['capability:visibility', 'visibility', 'Show or hide the window and declared interface regions'],
    ['appearance:bodyFont', 'bodyFont', 'Change the message font'],
    ['appearance-resource:mono', '{"kind":"font","path":"assets/mono.ttf"}', 'Use the font resource “assets/mono.ttf”'],
    ['command:refresh', '{"tool":"refresh","arguments":{"filter":{"done":false}},"shortcut":"Mod+R"}', 'Run tool “refresh”'],
    ['contribution:choose', '{"position":"composer.toolbar","kind":"select","tool":"refresh","match":{"roles":["assistant"],"tools":["refresh"],"plugins":["board"]},"options":["all","open"],"presentation":"popover"}', 'Show a selection list in the input toolbar'],
    ['view:broken', 'not-json', 'Permission details are unavailable'],
  ])('keeps the meaning of %s readable in permission consent', (subject, access, expected) => {
    const view = render(<GhostInstallConsentContent facts={{ kind: 'install', ghostId: 'board', name: 'Board', version: '1',
      permissions: [{ key: `ui:host:${subject}`, kind: 'panel', labelKey: 'uiHost', detailKey: 'uiHostAccess', detailArgs: { subject, access } }] }} />);
    openFullPermissions();
    expect(view.container.textContent).toContain(expected);
    expect(view.container.textContent).not.toContain(subject);
    expect(view.container.textContent).not.toMatch(/\{"|"position"|perm\.hostUi\./);
    if (subject === 'command:refresh') {
      expect(view.container.textContent).toContain('Parameters: Fields (“filter”: Fields (“done”: No))');
      expect(view.container.textContent).toContain('Shortcut: Mod+R');
    }
    if (subject === 'contribution:choose') {
      for (const text of ['Assistant', 'refresh', 'board', 'List [“all”, “open”]', 'Open beside the entry']) expect(view.container.textContent).toContain(text);
    }
  });

  // Tool arguments with different types must not look identical when approved.
  it('preserves parameter types and grouping in the readable permission text', () => {
    const values: unknown[] = [
      ['a', 'b'], ['a, b'], 'a, b', { a: { b: 'c' } }, { 'a: b': 'c' }, null, '—',
      [], {}, '', 1, '1', false, 'No', 'No value', 'List []', 'Fields ()',
      ['a”, “b'], ['a\\”, “b'], ['a\n', 'b'], ['a\\n', 'b'], { 'a”; “b': 'c' },
    ];
    const texts = values.map(tags => {
      const permissions = [{ key: 'ui:host:command:refresh', kind: 'panel' as const, labelKey: 'uiHost', detailKey: 'uiHostAccess',
        detailArgs: { subject: 'command:refresh', access: JSON.stringify({ tool: 'refresh', arguments: { tags } }) } }];
      const before = JSON.stringify(permissions);
      const view = render(<GhostInstallConsentContent facts={{ kind: 'install', ghostId: 'board', name: 'Board', version: '1', permissions }} />);
      openFullPermissions();
      const text = view.container.textContent;
      expect(JSON.stringify(permissions)).toBe(before);
      view.unmount();
      return text;
    });
    expect(new Set(texts).size).toBe(values.length);
  });

  it('explains every currently supported position without exposing translation keys', () => {
    const texts = HOST_UI_POSITIONS.map(position => hostPermissionText({ contributions: [{ id: 'entry', title: 'Entry', position,
      ...(position === 'composer.completion' ? { tool: 'refresh', trigger: '/' as const } :
        position === 'composer.attachment' ? { tool: 'refresh', accept: { extensions: ['.pdf'] } } : { view: 'board' }),
    }] }, 'contribution:entry'));
    expect(new Set(texts).size).toBe(HOST_UI_POSITIONS.length);
  });

  it('distinguishes setting identities, types, bounds and available values', () => {
    const common = { id: 'limit', title: 'Limit' };
    const settings: GhostHostUiSetting[] = [
      { ...common, type: 'number', default: 0, min: 0, max: 10 },
      { ...common, type: 'number', default: 1, min: 1, max: 10 },
      { ...common, type: 'number', default: 0, min: 0, max: 20 },
      { ...common, id: 'other-limit', type: 'number', default: 0, min: 0, max: 10 },
      { ...common, type: 'boolean', default: false },
      { ...common, type: 'string', default: 'a', maxLength: 2 },
      { ...common, type: 'string', default: 'a', maxLength: 3 },
      { ...common, type: 'string', default: 'a', maxLength: 2, options: [{ label: 'A', value: 'a' }] },
      { ...common, type: 'string', default: 'b', maxLength: 2, options: [{ label: 'B', value: 'b' }] },
    ];
    const texts = settings.map(field => hostPermissionText({ settings: [field] }, `setting:${field.id}`));
    for (const text of texts) { expect(text).toContain('setting'); expect(text).not.toContain('command'); }
    expect(texts[0]).toContain('Minimum: 0');
    expect(texts[0]).toContain('Maximum: 10');
    expect(texts[5]).toContain('Maximum characters: 2');
    expect(new Set(texts).size).toBe(settings.length);
  });

  it('distinguishes attachment filters and completion prefixes', () => {
    const filters = [{ extensions: ['.pdf'] }, { extensions: ['.txt'] },
      { mimeTypes: ['application/pdf'] }, { mimeTypes: ['*/*'] },
      { extensions: ['.pdf'], mimeTypes: ['application/pdf'] }, { extensions: ['.txt'], mimeTypes: ['application/pdf'] }];
    const texts = filters.map(accept => hostPermissionText({ contributions: [{ id: 'attach', title: 'Attach',
      position: 'composer.attachment', tool: 'refresh', accept }] }, 'contribution:attach'));
    expect(new Set(texts).size).toBe(filters.length);
    const prefixes = (['/', '@'] as const).map(trigger => hostPermissionText({ contributions: [{ id: 'complete', title: 'Complete',
      position: 'composer.completion', tool: 'refresh', trigger }] }, 'contribution:complete'));
    expect(prefixes[0]).not.toBe(prefixes[1]);
    expect(prefixes[0]).toContain('Completion prefix: “/”');
  });

  it('keeps named approval subjects distinguishable when their targets are unchanged', () => {
    for (const kind of ['view', 'command', 'contribution', 'appearance-resource']) {
      const texts = ['first', 'second'].map(id => {
        const host: GhostHostUi = kind === 'view' ? { views: [{ id, title: 'Same', resourceUri: 'ui://board', scope: 'global' }] } :
          kind === 'command' ? { commands: [{ id, title: 'Same', tool: 'refresh' }] } :
          kind === 'contribution' ? { contributions: [{ id, title: 'Same', position: 'message.actions', view: 'board' }] } :
          { appearance: { fields: ['uiFont'], resources: [{ id, kind: 'font', path: 'font.ttf' }] } };
        return hostPermissionText(host, `${kind}:${id}`);
      });
      expect(texts[0]).not.toBe(texts[1]);
    }
  });

  it('shows the added permissions of an update and returns the answer to Main', async () => {
    const request: GhostInstallConsentRequest = {
      requestId: 'consent-1',
      initiator: 'user',
      origin: 'custom-market',
      originLabel: 'Team market',
      originSource: { kind: 'git', repository: 'github.com/acme/plugins', sourceId: 'AbCdEfGhIjKlMnOpQrStUv' },
      facts: {
        kind: 'update', ghostId: 'weather-chip', name: 'Weather', version: '2.0.0',
        previousVersion: '1.0.0', added: [
          HOST,
          { ...HOST, key: 'network:host:forecast.weather.test', labelArgs: { host: 'forecast.weather.test' } },
        ], removed: [], unchangedCount: 1,
        builtinOauthClientChanged: false,
      },
    };
    const original = structuredClone(request.facts);
    let accept!: (value: boolean) => void;
    mocks.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { accept = resolve; }));
    render(<GhostInstallConsentHost />);
    await act(async () => { push?.(request); });

    const options = mocks.confirm.mock.calls[0][0] as {
      title: string;
      description: string;
      confirmText: string;
      content: ReactNode;
    };
    expect(options.title).toBe('settings.ghosts.installConsent.updateTitle:{"name":"Weather"}');
    expect(options.description).toContain('"from":"1.0.0"');
    expect(options.description).toContain('originCustomMarket');
    // PR #12684 maintainer review (2026-11-25): the desktop dialog also names the repository the package
    // comes from; before this change only the market name was shown.
    expect(options.description).toMatch(/originCustomMarket.* · settings\.ghosts\.installConsent\.originRepository:.*github\.com\/acme\/plugins/);
    expect(options.confirmText).toBe('settings.ghosts.installConsent.confirmUpdate');
    render(<>{options.content}</>);
    const overview = screen.getByRole('heading', { name: 'settings.ghosts.contribution.releaseNotes' }).closest('section')!;
    expect(within(overview).getByText(/upload\.weather\.test.*forecast\.weather\.test/)).toBeTruthy();
    openFullPermissions();
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText('Network targets')).toBeTruthy();
    expect(within(rows[0]).getByText('upload.weather.test, forecast.weather.test')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.installConsent.addedBadge')).toBeTruthy();
    expect(resolveInstallConsent).not.toHaveBeenCalled();
    await act(async () => { accept(true); });
    expect(resolveInstallConsent.mock.calls).toEqual([['consent-1', true]]);
    expect(request.facts).toEqual(original);
  });

  it('presents mixed capabilities by what users grant and preserves exact scope', () => {
    const manifest: GhostManifest = {
      schemaVersion: 3, id: 'board', name: 'Board', version: '1', kind: 'chip', entry: 'main.js',
      fs: true, notify: true, launch: 'resident', network: { hosts: ['api.example.test'] },
      systemPrompt: [{ id: 'style', text: 'Keep titles brief.', scope: 'selected-task', order: 3, agentKinds: ['codex'] }],
    };
    const permissions = ghostPermissionItems(manifest).filter(item => item.kind !== 'tool');
    const snapshot = structuredClone(permissions);
    render(<GhostInstallConsentContent facts={{ kind: 'install', ghostId: 'board', name: 'Board', version: '1', permissions }} />);
    openFullPermissions();
    for (const title of ['Device and files', 'Accounts and network', 'Tasks and AI', 'Code and background activity', 'Interface and notifications']) {
      expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    }
    expect(screen.getByText('settings.ghosts.perm.networkHost:{"host":"api.example.test"}')).toBeTruthy();
    expect(screen.getAllByText('settings.ghosts.installConsent.taskFilesAccess').length).toBeGreaterThan(0);
    const details = screen.getAllByText(/Keep titles brief/)[0]!.closest('details')!;
    expect(details.open).toBe(false);
    fireEvent.click(details.querySelector('summary')!);
    expect(details.textContent).toContain('Codex');
    expect(details.textContent).not.toContain('"agentKinds"');
    expect(details.textContent).not.toContain('"selected-task"');
    expect(permissions).toEqual(snapshot);
  });

  it('prioritizes verified purpose and consequences with the full list collapsed', () => {
    const manifest: GhostManifest = {
      schemaVersion: 3, id: 'board', name: 'Board', version: '1', kind: 'chip', entry: 'main.js',
      fs: true, notify: true, node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' },
    };
    render(<GhostInstallConsentContent facts={{ ...evaluateGhostInstallConsent(null, manifest)!,
      summary: 'Turn selected notes into a project summary.' }} />);
    const summary = screen.getByText('Turn selected notes into a project summary.');
    const risks = screen.getByRole('heading', { name: 'settings.ghosts.installConsent.risksTitle' });
    expect(summary.compareDocumentPosition(risks) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(risks.closest('section')!).getByText('settings.ghosts.installConsent.riskOutcomes.localProgram')).toBeTruthy();
    const riskSection = within(risks.closest('section')!);
    expect(riskSection.getByText(/your system account/i)).toBeTruthy();
    expect(riskSection.queryByText('settings.ghosts.perm.nodeRuntimeDetail')).toBeNull();
    expect(riskSection.queryByText('settings.ghosts.installConsent.taskFilesAccess')).toBeNull();
    const permissions = screen.getByText('settings.ghosts.detail.permissionsTitle').closest('details');
    const riskToggle = riskSection.getByRole('button', { name: 'settings.ghosts.installConsent.risksTitle' });
    expect(riskToggle.getAttribute('aria-expanded')).toBe('true');
    expect(permissions?.open).toBe(false);
    expect(riskSection.getAllByRole('listitem')).toHaveLength(1);

    fireEvent.click(riskToggle);
    expect(riskToggle.getAttribute('aria-expanded')).toBe('false');
    expect(riskSection.queryByRole('listitem')).toBeNull();
    openFullPermissions();
    expect(permissions?.open).toBe(true);
    expect(riskToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(riskToggle);
    expect(riskToggle.getAttribute('aria-expanded')).toBe('true');
    expect(riskSection.getAllByRole('listitem')).toHaveLength(1);
  });

  // Install consent §3.1, unit: the old dialog hid the only decision-relevant
  // capability behind Permissions when the author supplied no description or notes.
  it.each(['install', 'update'] as const)('explains a notification capability without author copy on %s', kind => {
    const previous: GhostManifest = { schemaVersion: 3, id: 'board', name: 'Board', version: '1.0.0',
      kind: 'chip', entry: 'main.js', node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' } };
    const facts = evaluateGhostInstallConsent(kind === 'install' ? null : {
      manifest: previous, dir: '/fixture/board', enabled: true, approval: { state: 'approved', revision: 'board-v1' },
    }, { ...previous, version: '2.0.0', notify: true })!;
    render(<GhostInstallConsentContent facts={facts} />);

    const notice = screen.getByText('settings.ghosts.perm.notify');
    const risks = screen.getByRole('heading', { name: 'settings.ghosts.installConsent.risksTitle' });
    expect(notice.compareDocumentPosition(risks) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(notice.closest('details')).toBeNull();
    expect(screen.getByText('settings.ghosts.detail.permissionsTitle').closest('details')?.open).toBe(false);
    expect(screen.queryByRole('heading', { name: 'settings.ghosts.installConsent.retainedRisks' }) !== null).toBe(kind === 'update');
  });

  // Install consent §3.1, unit: native execution, including automatic startup,
  // shares one consequence. The different ways it starts still matter.
  it.each(['install', 'update', 'update with existing startup'] as const)('states each high-risk consequence once and explains browser access on %s', kind => {
    const manifest: GhostManifest = { schemaVersion: 3, id: 'board', name: 'Board', version: '1.0.0', kind: 'chip', entry: 'main.js',
      node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' }, agent: { hostTools: ['terminal', 'browser'] },
      browserExtension: { protocol: 'cindy-browser-extension/3', extensionIds: ['a'.repeat(32)], pageControl: true,
        nativeHost: { name: 'com.example.board', binary: 'native-host' } },
    };
    const previous: GhostManifest = { ...manifest, version: '0.9.0', node: {
      entry: 'worker.cjs', protocol: 'json-rpc-stdio', ...(kind === 'update with existing startup' ? { lifecycle: 'resident' } : {}),
    },
      agent: { hostTools: ['browser'] }, browserExtension: undefined };
    render(<GhostInstallConsentContent facts={evaluateGhostInstallConsent(kind === 'install' ? null : {
      manifest: previous, dir: '/fixture/board', enabled: true, approval: { state: 'approved', revision: 'board-v1' },
    }, manifest)!} />);
    const risks = within(screen.getByRole('heading', { name: 'settings.ghosts.installConsent.risksTitle' }).closest('section')!);
    expect(risks.getAllByRole('listitem')).toHaveLength(2);
    expect(risks.getByText(/start.*automatically.*enabled/i)).toBeTruthy();
    expect(risks.queryByText(/could already run programs/i) !== null).toBe(kind === 'update');
    expect(risks.queryByText(/existing background program still starts/i) !== null).toBe(kind === 'update with existing startup');
    expect(risks.getByText(/select “My browser”/i)).toBeTruthy();
    expect(risks.queryByText(/com\.example\.board/)).toBeNull();
    expect(risks.queryByRole('heading', { name: 'settings.ghosts.installConsent.retainedRisks' })).toBeNull();
    expect(risks.queryAllByText('settings.ghosts.installConsent.riskScopeExpanded')).toHaveLength(kind === 'install' ? 0 : 1);
  });

  // Install consent §3.1, unit: an OAuth account can be understood without
  // guessing what an unfamiliar provider scope means or dropping the exact value.
  it('keeps the account and destination readable and the exact scope available on demand', () => {
    render(<GhostInstallConsentContent facts={{ kind: 'install', ghostId: 'board', name: 'Board', version: '1',
      permissions: [{ key: 'network:secret:cloud', kind: 'network', labelKey: 'networkSecretOauth',
        labelArgs: { name: 'Cloud', host: 'cloud.example.test' }, detailKey: 'networkSecretOauthDetail', detail: 'files.read' }],
    }} />);
    openFullPermissions();
    const row = screen.getByRole('listitem');
    expect(row.textContent).toContain('Cloud');
    expect(row.textContent).toContain('cloud.example.test');
    const details = within(row).getByText('files.read').closest('details');
    expect(details?.open).toBe(false);
    fireEvent.click(details!.querySelector('summary')!);
    expect(details?.open).toBe(true);
  });

  it.each(['install', 'update'] as const)('keeps every permission available for %s consent', (kind) => {
    const permissions = (group: string) => Array.from({ length: 6 }, (_, index) => ({
      key: `${group}-${index}`,
      kind: 'panel' as const,
      labelKey: 'uiHost',
      detail: `${group} permission ${index + 1}`,
    }));
    const base = { ghostId: 'board', name: 'Board', version: '2' };
    const added = permissions('Added');
    const removed = permissions('Removed');
    const facts = kind === 'install'
      ? { ...base, kind, permissions: added }
      : { ...base, kind, previousVersion: '1', added, removed, unchangedCount: 0, builtinOauthClientChanged: false };
    render(<GhostInstallConsentContent facts={facts} />);

    openFullPermissions();
    for (const permission of kind === 'install' ? added : [...added, ...removed]) {
      expect(screen.getByText(permission.detail)).toBeTruthy();
    }
  });

  it('shows first-use capability consent without claiming a package update or source', async () => {
    render(<GhostInstallConsentHost />);
    await act(async () => push?.({
      requestId:'tasks', purpose:'task-capability', initiator:'user', origin:'local-file',
      facts:{kind:'update',ghostId:'p',name:'Plugin',version:'1',previousVersion:'1',
        added:[{key:'agent:tasks',kind:'agent',labelKey:'agentTasks',detailKey:'agentTasksDetail'}],
        removed:[],unchangedCount:2,builtinOauthClientChanged:false},
    }));
    const options = mocks.confirm.mock.calls[0][0];
    expect(options.title).toBe('Plugin');
    expect(options.description).toBe('settings.ghosts.installConsent.addedTitle');
    expect(options.confirmText).toBe('settings.ghosts.connections.confirmAllow');
    render(<>{options.content}</>);
    expect(screen.getByText('settings.ghosts.perm.agentTasksDetail')).toBeTruthy();
    expect(screen.queryByText('settings.ghosts.installConsent.updateDescription')).toBeNull();
    await waitFor(()=>expect(resolveInstallConsent).toHaveBeenCalledWith('tasks',true));
  });

  // Shared same-ID packages need a distinct replacement action and accurate
  // state impact even with no added permissions (unit: real Host, fake Main).
  it.each([false, true])('explains shared replacement without changing source rules (sourceChanged=%s)', async sourceChanged => {
    render(<GhostInstallConsentHost />);
    await act(async () => push?.({
      requestId: 'share-replace', purpose: 'share-replace', initiator: 'user', origin: 'local-file',
      target: { namespace: null, sourceChanged, otherCopies: 0 },
      facts: { kind: 'update', ghostId: 'weather-chip', name: 'Weather', version: '1.0.0',
        previousVersion: '1.0.0', added: [], removed: [], unchangedCount: 1, builtinOauthClientChanged: false },
    }));
    const options = mocks.confirm.mock.calls[0][0];
    expect(options.title).toBe('sharing.localReplaceTitle:{"name":"Weather"}');
    expect(options.confirmText).toBe('sharing.localReplaceButton');
    render(<>{options.content}</>);
    expect(screen.getByText('sharing.localReplaceNotice')).toBeTruthy();
    expect(screen.queryByText('sharing.localReplaceRetainsState') !== null).toBe(!sourceChanged);
    expect(screen.queryByText('settings.ghosts.installConsent.sourceChanged') !== null).toBe(sourceChanged);
    await waitFor(() => expect(resolveInstallConsent).toHaveBeenCalledWith('share-replace', true));
  });

  it('answers cancel when Main dismisses the pending dialog', async () => {
    let seenSignal: AbortSignal | undefined;
    mocks.confirm.mockImplementation(
      (_options: unknown, signal: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          seenSignal = signal;
          signal.addEventListener('abort', () => resolve(false));
        }),
    );
    render(<GhostInstallConsentHost />);
    await act(async () => {
      push?.({
        requestId: 'consent-2',
        initiator: 'user',
        origin: 'local-file',
        facts: { kind: 'install', ghostId: 'weather-chip', name: 'Weather', version: '1.0.0', permissions: [] },
      });
    });
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    await act(async () => {
      dismiss?.({ requestId: 'consent-2' });
    });
    expect(seenSignal?.aborted).toBe(true);
    await waitFor(() => expect(resolveInstallConsent).toHaveBeenCalledWith('consent-2', false));
  });

  // 生产入口与可观察结果：GhostInstallConsentHost 收到带 runningEngineTurnCount 的更新请求时，
  // 展示运行中任务中断警告、隐藏空更新说明，并使用「中断任务并更新」确认按钮文案。
  // Bug／规则依据：2026-12-02 实机故障（更新引擎插件前无运行中任务提示与确认）。
  // 现有覆盖缺口：既有测试仅覆盖权限变更与来源变更确认，未覆盖 runningEngineTurnCount 呈现。
  // 最小失败输入与 tier：unit (jsdom)，无新增权限但带 runningEngineTurnCount: 3 的更新请求。
  it('warns about active tasks and updates the confirm button when runningEngineTurnCount is positive', async () => {
    mocks.confirm.mockResolvedValueOnce(true);
    render(<GhostInstallConsentHost />);
    await act(async () => {
      push?.({
        requestId: 'running-engine-1',
        initiator: 'user',
        origin: 'market',
        runningEngineTurnCount: 3,
        facts: {
          kind: 'update',
          ghostId: 'cindy-antigravity-acp',
          name: 'Antigravity',
          version: '0.7.13',
          previousVersion: '0.7.12',
          added: [],
          removed: [],
          unchangedCount: 2,
          builtinOauthClientChanged: false,
        },
      });
    });
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    const options = mocks.confirm.mock.calls[0][0];
    expect(options.confirmText).toBe('settings.ghosts.installConsent.confirmUpdateRunningEngine');
    const contentView = render(options.content);
    const text = contentView.container.textContent ?? '';
    expect(text).toContain('settings.ghosts.installConsent.runningEngineTasksWarning');
    expect(text).not.toContain('settings.ghosts.contribution.noReleaseNotes');
    contentView.unmount();
    await waitFor(() => expect(resolveInstallConsent).toHaveBeenCalledWith('running-engine-1', true));
  });

  it.each([
    ['confirm', true, { deferAfterEngineTurns: true }] as const,
    ['tertiary', true, undefined] as const,
    ['cancel', false, undefined] as const,
  ])('offers three-button deferrable dialog and maps %s accurately', async (choice, expectedConfirmed, expectedOpts) => {
    mocks.confirmThree.mockReset().mockResolvedValueOnce(choice);
    render(<GhostInstallConsentHost />);
    await act(async () => {
      push?.({
        requestId: `defer-engine-${choice}`,
        initiator: 'user',
        origin: 'market',
        runningEngineTurnCount: 1,
        allowDeferAfterEngineTurns: true,
        facts: {
          kind: 'update',
          ghostId: 'cindy-antigravity-acp',
          name: 'Antigravity',
          version: '0.7.16',
          previousVersion: '0.7.15',
          added: [],
          removed: [],
          unchangedCount: 2,
          builtinOauthClientChanged: false,
        },
      });
    });
    await waitFor(() => expect(mocks.confirmThree).toHaveBeenCalledTimes(1));
    const options = mocks.confirmThree.mock.calls[0][0];
    expect(options.confirmText).toBe('settings.ghosts.installConsent.deferUpdateAfterTasks');
    expect(options.tertiaryText).toBe('settings.ghosts.installConsent.confirmUpdateRunningEngine');
    const contentView = render(options.content);
    expect(contentView.container.textContent).toContain('settings.ghosts.installConsent.runningEngineTasksWarningDeferrable');
    contentView.unmount();
    if (expectedOpts) {
      await waitFor(() => expect(resolveInstallConsent).toHaveBeenCalledWith(`defer-engine-${choice}`, expectedConfirmed, expectedOpts));
    } else {
      await waitFor(() => expect(resolveInstallConsent).toHaveBeenCalledWith(`defer-engine-${choice}`, expectedConfirmed));
    }
  });
});

// PR #12731 maintainer review 6057084746 (unit, shared confirmation content): the source-change notice may only ask
// the user to trust "the repository shown above" when a repository is shown. A local folder, a missing or malformed
// identity and the official market each get wording that names no repository.
describe('source-change notice wording', () => {
  const facts = { kind: 'install' as const, ghostId: 'weather', name: 'Weather', version: '2.0.0', permissions: [] };
  it.each([
    ['a shown repository', 'custom-market' as const, { kind: 'git' as const, repository: 'github.com/acme/plugins', sourceId: 'AbCdEfGhIjKlMnOpQrStUv' }, 'originSourceChanged'],
    ['a local folder', 'custom-market' as const, { kind: 'local' as const, sourceId: 'AbCdEfGhIjKlMnOpQrStUv' }, 'sourceChangedIsolated'],
    ['no source identity', 'custom-market' as const, undefined, 'sourceChangedIsolated'],
    ['a malformed identity', 'custom-market' as const, { kind: 'git' } as never, 'sourceChangedIsolated'],
    ['the official market', 'market' as const, undefined, 'marketSourceChanged'],
  ])('uses the right notice for %s', (_label, origin, originSource, expected) => {
    const view = render(<GhostInstallConsentContent facts={facts} origin={origin} originSourceChanged originSource={originSource} />);
    const text = view.container.textContent ?? '';
    expect(text).toContain(`settings.ghosts.installConsent.${expected}`);
    for (const other of ['originSourceChanged', 'sourceChangedIsolated', 'marketSourceChanged'].filter((key) => key !== expected)) {
      expect(text).not.toContain(`settings.ghosts.installConsent.${other}`);
    }
    view.unmount();
  });
});

