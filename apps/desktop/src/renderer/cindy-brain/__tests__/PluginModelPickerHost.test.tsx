// @vitest-environment jsdom
/** Test value: mounts the real Host and shared confirmation dialog. Existing picker tests do not
 * cover the plugin IPC round trip. Minimal inputs: choose/confirm, cancel, rejected source,
 * Host dismissal and a remote view. Protects plugin-security §3 and DESIGN §4; tier: unit.
 * Standalone wall time: 2.18s (2026-10-28). */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { PluginModelPickerHost } from '../PluginModelPickerHost';
import type { PluginModelPickerPresentation } from '../../../shared/pluginModelPicker';
import type { ModelGroupResolveResult, ModelGroupsConfig } from '../../../shared/modelGroups';
import { ModelGroupsPickerSection } from '@/components/new-chat/ModelGroupsPickerSection';
import zh from '../../i18n/locales/zh-CN/common.json';

const modelGroupMocks = vi.hoisted(() => ({
  resolveModelGroup: vi.fn<typeof import('@/features/model-groups/modelGroupsClient').resolveModelGroup>(),
  config: {
    routes: [
      { id: 'pr-follow', name: 'PR跟进', strategy: 'order', candidates: [] },
      { id: 'mr-follow', name: 'MR跟进', strategy: 'order', candidates: [] },
    ],
  } as unknown as ModelGroupsConfig,
}));

vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  resolveModelGroup: modelGroupMocks.resolveModelGroup,
  useModelGroups: () => ({ config: modelGroupMocks.config }),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => {
      const value = key
        .split('.')
        .reduce<unknown>((v, part) => (v as Record<string, unknown>)?.[part], zh);
      return typeof value === 'string' ? value.replace('{{name}}', options?.name ?? '') : key;
    },
  }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['codex'] }));
const resolveGroup = modelGroupMocks.resolveModelGroup;
vi.mock('@/components/new-chat/ModelRouteSelector', () => ({
  ModelRouteSelectorContent: (
    props: ComponentProps<
      typeof import('@/components/new-chat/ModelSelector').ModelSelectorContent
    >,
  ) => {
    const [groupsOnly, showGroupsOnly] = useState(false);
    return (
    <>
      <button
        onClick={() =>
          props.onUnifiedSelect?.({
            agentDevice: selectedLocation ? { deviceId: selectedLocation, name: 'Shared' } : null,
            providerId: 'chosen-provider',
            modelId: 'chosen-model',
            engine: 'codex',
            effort: 'high',
            fast: 'ultrafast',
            favoriteUid: null,
          })
        }
      >
        Choose model
      </button>
      <button
        onClick={() =>
          props.pluginEngines?.onSelect({
            providerId: 'acp-plugin:antigravity:agy',
            modelId: 'gemini-4-neon',
            effort: 'high',
            ...(selectedLocation ? { deviceId: selectedLocation } : {}),
          })
        }
      >
        Choose plugin engine
      </button>
      <button
        onClick={() =>
          props.pluginEngines?.onSelectEffort?.({
            providerId: 'acp-plugin:antigravity:agy',
            modelId: 'gemini-4-neon',
            effort: 'max',
            ...(selectedLocation ? { deviceId: selectedLocation } : {}),
          })
        }
      >
        Adjust plugin engine effort
      </button>
      {props.modelGroups ? (
        <>
          <button type="button" onClick={() => showGroupsOnly(true)}>Model groups</button>
          <ModelGroupsPickerSection
            key={groupsOnly ? 'groups' : 'all'}
            picker={props.modelGroups}
            query=""
            onPicked={() => props.onDismiss?.()}
            variant={groupsOnly ? undefined : 'all'}
          />
          {props.modelGroups.onPickMerged ? (
            <>
              <button
                onClick={() =>
                  void props.modelGroups?.onPickMerged?.(
                    { type: 'route', id: 'src:openai' },
                    { effort: 'xhigh', fastMode: 'ultrafast' },
                  )
                }
              >
                Pick merged route
              </button>
              <button
                onClick={() =>
                  void props.modelGroups?.onPickMerged?.(
                    { type: 'route', id: 'src:agy-neon' },
                    { effort: 'high', taskEffort: false },
                  )
                }
              >
                Reset merged route effort
              </button>
            </>
          ) : null}
        </>
      ) : null}
      <button onClick={() => props.onDismiss?.()}>Dismiss popover</button>
      {/* A model row under a merged provider route; the selector dismisses only after success. */}
      <button
        onClick={async () => {
          const picked = await props.modelGroups?.onPickMerged?.({ type: 'route', id: 'src:opus' }, { effort: 'max' });
          if (picked !== false) props.onDismiss?.();
        }}
      >
        Choose merged route model
      </button>
    </>
    );
  },
}));
let selectedLocation: string | undefined;
let push: (request: PluginModelPickerPresentation) => void;
let dismiss: (request: { requestId: string }) => void;
const resolve = vi.fn(),
  remote = vi.fn();
const request = {
  requestId: 'request',
  ghostId: 'example',
  ghostName: '示例插件',
  expiresAt: Date.now() + 90_000,
};
let guest: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  guest = document.createElement('webview');
  Object.assign(guest, {
    getWebContentsId: () => 42,
    getBoundingClientRect: () => new DOMRect(100, 50, 800, 600),
  });
  document.body.appendChild(guest);
  selectedLocation = undefined;
  resolveGroup.mockReset().mockResolvedValue(null);
  resolve.mockReset().mockResolvedValue({ handled: true, accepted: true });
  remote.mockReset().mockResolvedValue({ handled: true, accepted: true });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      ghosts: {
        onModelPickerRequest: (cb: typeof push) => {
          push = cb;
          return () => {};
        },
        onModelPickerDismissed: (cb: typeof dismiss) => {
          dismiss = cb;
          return () => {};
        },
        resolveModelPicker: resolve,
        answerRemoteModelPicker: remote,
      },
    },
  });
});
afterEach(() => { cleanup(); guest.remove(); vi.unstubAllGlobals(); });

it('keeps the full configuration as a draft until the user confirms, then returns it to Host', async () => {
  render(<PluginModelPickerHost />);
  act(() => push(request));
  expect(screen.getByText('为插件「示例插件」选择模型')).toBeTruthy();
  fireEvent.click(screen.getByText('Choose model'));
  expect(resolve).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await waitFor(() =>
    expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
      providerId: 'chosen-provider',
      model: 'chosen-model',
      agentKind: 'codex',
      effort: 'high',
      fastMode: 'ultrafast',
    }),
  );
});

it('returns cancellation without a model and removes the dialog on Host dismissal', async () => {
  render(<PluginModelPickerHost />);
  act(() => push(request));
  fireEvent.click(screen.getByRole('button', { name: zh.commonUi.confirmDialog.cancel }));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null));
  act(() => dismiss({ requestId: 'request' }));
  await waitFor(() => expect(screen.queryByText('为插件「示例插件」选择模型')).toBeNull());
  // A late remote poll must not reopen a picker the Host has already settled.
  act(() => push(request));
  expect(screen.queryByText('为插件「示例插件」选择模型')).toBeNull();
});

it('keeps the choice editable and reports an unavailable source after Host rejects it', async () => {
  resolve.mockResolvedValue({ handled: true, accepted: false });
  render(<PluginModelPickerHost />);
  act(() => push(request));
  fireEvent.click(screen.getByText('Choose model'));
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await screen.findByText(zh.settings.ghosts.modelPicker.unavailable);
  expect(screen.getByText('Choose model')).toBeTruthy();
});

it('returns remote selections through the original view without calling local plugin IPC', async () => {
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, deviceId: 'other-computer', remoteViewId: 'remote-view' }));
  fireEvent.click(screen.getByText('Choose model'));
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await waitFor(() =>
    expect(remote).toHaveBeenCalledWith(
      'remote-view',
      'request',
      expect.objectContaining({ model: 'chosen-model' }),
    ),
  );
  expect(resolve).not.toHaveBeenCalled();
});

it('keeps the active picker when another execution computer asks for a selection', async () => {
  render(<PluginModelPickerHost />);
  act(() => push(request));
  act(() =>
    push({
      ...request,
      requestId: 'second',
      ghostName: 'Other plugin',
      remoteViewId: 'remote-view',
    }),
  );
  await waitFor(() =>
    expect(remote).toHaveBeenCalledExactlyOnceWith('remote-view', 'second', null),
  );
  expect(screen.getByText('为插件「示例插件」选择模型')).toBeTruthy();
  expect(screen.queryByText('Other plugin')).toBeNull();
});

// Bug: plugin picker dropped the remote source even when the unified picker selected it.
// Existing local-only case cannot distinguish a local provider with the same ID. Tier: unit.
it('returns the selected share location with the confirmed model', async () => {
  selectedLocation = 'share:fixture';
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, allowRemote: true }));
  fireEvent.click(screen.getByText('Choose model'));
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('request', expect.objectContaining({
    agentDeviceId: 'share:fixture', providerId: 'chosen-provider', model: 'chosen-model',
  })));
});

// Test value: page-local button requests must reuse the Host popover and return a route
// immediately without a second confirmation. Minimal input: one guest and anchor; an absent
// guest must cancel. Dialog tests do not cover this branch. User request: panel parity; tier: unit.
it('opens the shared selector at the plugin button and returns the full choice without a dialog', async () => {
  selectedLocation = 'share:fixture';
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, allowRemote: true, pageAnchor: {
    guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 },
  } }));
  expect(screen.queryByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration })).toBeNull();
  fireEvent.click(screen.getByText('Choose model'));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('request', {
    agentDeviceId: 'share:fixture', providerId: 'chosen-provider', model: 'chosen-model',
    agentKind: 'codex', effort: 'high', fastMode: 'ultrafast',
  }));
});

it('retains the popover when the Host rejects the selected route', async () => {
  resolve.mockResolvedValue({ handled: true, accepted: false });
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } } }));
  fireEvent.click(screen.getByText('Choose model'));
  await screen.findByText(zh.settings.ghosts.modelPicker.unavailable);
  expect(screen.getByText('Choose model')).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() => expect(resolve).toHaveBeenLastCalledWith('request', null));
});

// Greptile #8964: Escape was swallowed by the selection lock during remote validation.
// Existing rejection coverage only presses Escape after validation completes. Minimal input:
// one unresolved route response followed by Escape; late responses must stay ignored. Tier: unit.
it('cancels during remote validation and ignores the superseded response', async () => {
  let finishValidation!: (value: { handled: boolean; accepted: boolean }) => void;
  resolve.mockImplementationOnce(() => new Promise((done) => { finishValidation = done; }));
  selectedLocation = 'share:fixture';
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, allowRemote: true, pageAnchor: {
    guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 },
  } }));
  fireEvent.click(screen.getByText('Choose model'));
  expect(resolve).toHaveBeenCalledWith('request', expect.objectContaining({ agentDeviceId: 'share:fixture' }));
  await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' }); });
  expect(resolve).toHaveBeenLastCalledWith('request', null);
  await act(async () => { finishValidation({ handled: false, accepted: false }); });
  expect(screen.queryByText(zh.settings.ghosts.modelPicker.unavailable)).toBeNull();
});

it('cancels when the originating plugin page is gone instead of opening on a different page', async () => {
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, pageAnchor: { guestId: 99, rect: { x: 20, y: 30, width: 160, height: 32 } } }));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('request', null));
  expect(screen.queryByText('Choose model')).toBeNull();
});

it('returns a confirmed plugin engine (acp) selection with effort and run location', async () => {
  selectedLocation = 'mac-mini';
  render(<PluginModelPickerHost />);
  act(() => push({
    ...request,
    allowRemote: true,
    initial: {
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      model: 'gemini-4-neon',
      effort: 'low',
      fastMode: false,
    },
    pageAnchor: {
      guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 },
    },
  }));
  fireEvent.click(screen.getByText('Choose plugin engine'));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('request', {
    agentDeviceId: 'mac-mini',
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    agentKind: 'acp',
    effort: 'high',
    fastMode: false,
  }));
});

it('keeps ACP effort adjustments in popover draft until dismiss and cancels on Escape', async () => {
  render(<PluginModelPickerHost />);
  act(() => push({
    ...request,
    initial: {
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      model: 'gemini-4-neon',
      effort: 'low',
      fastMode: false,
    },
    pageAnchor: {
      guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 },
    },
  }));
  fireEvent.click(screen.getByText('Adjust plugin engine effort'));
  expect(resolve).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Dismiss popover'));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    agentKind: 'acp',
    effort: 'max',
    fastMode: false,
  }));
});

// Bug(2026-12-01): ModelGroupsPickerSection called onPicked->close->answer(null) synchronously
// before resolveModelGroup completed, cancelling the popover picker instead of submitting the group.
it('waits for model group resolution in popover instead of cancelling on synchronous dismiss', async () => {
  let finishResolve!: (value: ModelGroupResolveResult) => void;
  modelGroupMocks.resolveModelGroup.mockImplementationOnce(
    () => new Promise((done) => { finishResolve = done; }),
  );
  render(<PluginModelPickerHost />);
  act(() => push({
    ...request,
    pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } },
  }));

  fireEvent.click(screen.getByText('PR跟进'));
  expect(resolve).not.toHaveBeenCalled();

  await act(async () => {
    finishResolve({
      outcome: 'routed',
      groupName: 'PR跟进',
      route: {
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        effort: 'high',
      },
      modelName: 'GPT-6.2-Sol',
      sourceName: 'OpenAI',
      why: 'order',
      quota: null,
      trace: [],
    });
  });

  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    providerId: 'openai-a',
    model: 'gpt-6.2-sol',
    agentKind: 'codex',
    effort: 'high',
    fastMode: false,
    modelGroup: 'pr-follow',
  }));
});

it.each(['popover', 'dialog'])('uses the latest model group across categories in the %s', async (surface) => {
  let finishFirst!: (value: ModelGroupResolveResult) => void;
  let finishSecond!: (value: ModelGroupResolveResult) => void;
  modelGroupMocks.resolveModelGroup
    .mockImplementationOnce(() => new Promise((done) => { finishFirst = done; }))
    .mockImplementationOnce(() => new Promise((done) => { finishSecond = done; }));
  const routed: ModelGroupResolveResult = {
    outcome: 'routed',
    groupName: 'PR跟进',
    route: { agentKind: 'codex', providerId: 'openai-a', model: 'first-model' },
    modelName: 'First model',
    sourceName: 'OpenAI',
    why: 'order',
    quota: null,
    trace: [],
  };
  render(<PluginModelPickerHost />);
  act(() => push({
    ...request,
    initial: { agentKind: 'codex', providerId: 'openai-a', model: 'old-model', effort: '', fastMode: false },
    ...(surface === 'popover' ? { pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } } } : {}),
  }));

  fireEvent.click(screen.getByText('PR跟进'));
  fireEvent.click(screen.getByText('Model groups'));
  fireEvent.click(screen.getByText('MR跟进'));
  await act(async () => finishFirst(routed));
  expect(resolve).not.toHaveBeenCalled();
  if (surface === 'dialog') {
    fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
    expect(resolve).not.toHaveBeenCalled();
  }

  await act(async () => finishSecond({
    ...routed,
    groupName: 'MR跟进',
    route: { ...routed.route, model: 'second-model' },
  }));
  if (surface === 'dialog') {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
    });
  }
  expect(resolve).toHaveBeenCalledExactlyOnceWith('request', expect.objectContaining({
    modelGroup: 'mr-follow',
    model: 'second-model',
  }));
});

it('renders optional clearOption in popover and resolves an explicit clear reply', async () => {
  render(<PluginModelPickerHost />);
  act(() => push({
    ...request,
    pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } },
    clearOption: { label: '跟随当前任务', selected: false },
  }));

  fireEvent.click(screen.getByRole('button', { name: '跟随当前任务' }));
  await waitFor(() =>
    expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null, { cleared: true }),
  );
});

it('resolves merged provider selection in popover with modelGroup, effort, and fastMode atomically', async () => {
  modelGroupMocks.resolveModelGroup.mockResolvedValueOnce({
    outcome: 'routed',
    groupName: 'OpenAI',
    route: {
      agentKind: 'codex',
      providerId: 'openai-sub-1',
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      fastMode: 'ultrafast',
    },
    modelName: 'GPT-6.2-Sol',
    sourceName: 'OpenAI',
    why: 'order',
    quota: null,
    trace: [],
  });
  render(<PluginModelPickerHost />);
  act(() => push({
    ...request,
    pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } },
  }));

  fireEvent.click(screen.getByText('Pick merged route'));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    providerId: 'openai-sub-1',
    model: 'gpt-6.2-sol',
    agentKind: 'codex',
    effort: 'xhigh',
    fastMode: 'ultrafast',
    modelGroup: 'src:openai',
  }));
  expect(resolveGroup).toHaveBeenCalledWith(
    { type: 'route', id: 'src:openai' },
    { effort: 'xhigh', fastMode: 'ultrafast' },
    { agentDeviceId: null },
  );
});
// Bug 2026-12-01 (WeChat plugin): smart routes could not be chosen from a plugin's picker. A smart
// route row dismissed the popover before its source was picked, cancelling the choice; a merged
// provider row answered its representative model before the route was attached, dropping it.
// Existing tests only choose concrete models. Minimal inputs: one routed resolution per row kind,
// then an unroutable one. Tier: unit.
const routed = (route: Extract<ModelGroupResolveResult, { outcome: 'routed' }>['route']): ModelGroupResolveResult => ({
  outcome: 'routed', groupName: 'Fast', route, modelName: 'm', sourceName: 's', why: 'order', quota: null, trace: [],
});
const popover = { ...request, allowRemote: true, pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } } };

it('returns a smart route chosen in the popover with its picked source instead of cancelling', async () => {
  let finishRoute!: (value: ModelGroupResolveResult) => void;
  resolveGroup.mockImplementationOnce(() => new Promise((done) => { finishRoute = done; }));
  render(<PluginModelPickerHost />);
  act(() => push(popover));
  fireEvent.click(screen.getByText('PR跟进'));
  expect(resolve).not.toHaveBeenCalled();
  await act(async () => {
    finishRoute(routed({ agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: '', effort: 'high', agentDeviceId: 'mac-mini' }));
  });
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    agentDeviceId: 'mac-mini', providerId: 'acp-plugin:antigravity:agy', model: 'default',
    agentKind: 'acp', effort: 'high', fastMode: false, modelGroup: 'pr-follow',
  }));
  expect(resolveGroup).toHaveBeenCalledWith({ type: 'route', id: 'pr-follow' }, undefined, undefined);
});

it('lets a merged provider route pick the source with the row effort and keeps the route', async () => {
  resolveGroup.mockResolvedValueOnce(routed({ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', effort: 'max', agentDeviceId: 'share:team' }));
  render(<PluginModelPickerHost />);
  act(() => push(popover));
  fireEvent.click(screen.getByText('Choose merged route model'));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    agentDeviceId: 'share:team', providerId: 'anthropic', model: 'claude-opus-5-5',
    agentKind: 'cc', effort: 'max', fastMode: false, modelGroup: 'src:opus',
  }));
  expect(resolveGroup).toHaveBeenCalledWith({ type: 'route', id: 'src:opus' }, { effort: 'max' }, undefined);
});

it('keeps the popover open and reports it when a smart route has no usable source', async () => {
  resolveGroup.mockResolvedValueOnce({ outcome: 'unavailable', groupName: 'Fast', trace: [] });
  render(<PluginModelPickerHost />);
  act(() => push({ ...popover, allowRemote: false }));
  fireEvent.click(screen.getByText('PR跟进'));
  await screen.findByText(zh.settings.ghosts.modelPicker.unavailable);
  expect(resolve).not.toHaveBeenCalled();
  // A plugin that cannot run remotely only gets local sources from the route.
  expect(resolveGroup).toHaveBeenCalledWith({ type: 'route', id: 'pr-follow' }, undefined, { agentDeviceId: null });
  fireEvent.click(screen.getByText('Dismiss popover'));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null));
});

it('keeps a merged provider route on the dialog draft until the user confirms', async () => {
  resolveGroup.mockResolvedValueOnce(routed({ agentKind: 'codex', providerId: 'openai', model: 'gpt-6', effort: 'high' }));
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, allowRemote: true }));
  fireEvent.click(screen.getByText('Choose merged route model'));
  await waitFor(() => expect(resolveGroup).toHaveBeenCalled());
  expect(resolve).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    providerId: 'openai', model: 'gpt-6', agentKind: 'codex', effort: 'high', fastMode: false, modelGroup: 'src:opus',
  }));
});

// Greptile review on #14392 (P1): while the dialog waited for a merged provider route to pick its
// source, confirmation still sent the previous draft, and a late pick replaced a model chosen in
// the meantime. Minimal input: one unresolved route pick, a concrete choice, then the late pick.
it('waits for a route pick before confirming and ignores a pick overtaken by a newer choice', async () => {
  let finishRoute!: (value: ModelGroupResolveResult) => void;
  resolveGroup.mockImplementationOnce(() => new Promise((done) => { finishRoute = done; }));
  render(<PluginModelPickerHost />);
  act(() => push({
    ...request,
    allowRemote: true,
    initial: { agentKind: 'codex', providerId: 'old-provider', model: 'old-model', effort: 'low', fastMode: false },
  }));
  const confirm = () => screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }) as HTMLButtonElement;
  fireEvent.click(screen.getByText('Choose merged route model'));
  await waitFor(() => expect(confirm().disabled).toBe(true));
  fireEvent.click(screen.getByText('Choose model'));
  await act(async () => {
    finishRoute(routed({ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', effort: 'max' }));
  });
  await waitFor(() => expect(confirm().disabled).toBe(false));
  fireEvent.click(confirm());
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    providerId: 'chosen-provider', model: 'chosen-model', agentKind: 'codex', effort: 'high', fastMode: 'ultrafast',
  }));
});

it('does not answer with a popover route pick overtaken by a newer choice', async () => {
  let finishRoute!: (value: ModelGroupResolveResult) => void;
  resolveGroup.mockImplementationOnce(() => new Promise((done) => { finishRoute = done; }));
  // The newer concrete choice is rejected, so the popover stays open when the old pick returns.
  resolve.mockResolvedValue({ handled: true, accepted: false });
  render(<PluginModelPickerHost />);
  act(() => push(popover));
  fireEvent.click(screen.getByText('PR跟进'));
  fireEvent.click(screen.getByText('Choose model'));
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
  await act(async () => {
    finishRoute(routed({ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', effort: 'max' }));
  });
  expect(resolve).toHaveBeenCalledExactlyOnceWith('request', expect.objectContaining({ model: 'chosen-model' }));
});

it('keeps merged plugin effort reset in popover draft until dismiss (including slow in-flight resolve)', async () => {
  let finishResetResolve!: (value: ModelGroupResolveResult) => void;
  resolveGroup.mockImplementationOnce(
    () => new Promise((done) => { finishResetResolve = done; }),
  );
  render(<PluginModelPickerHost />);
  act(() => push({
    ...popover,
    initial: {
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      model: 'gemini-4-neon',
      effort: 'medium',
      fastMode: false,
      modelGroup: 'src:agy-neon',
    },
  }));
  fireEvent.click(screen.getByText('Reset merged route effort'));
  expect(resolveGroup).toHaveBeenCalledWith(
    { type: 'route', id: 'src:agy-neon' },
    { effort: 'high' },
    undefined,
  );
  expect(resolve).not.toHaveBeenCalled();

  // Normal dismiss while resolveModelGroup is still in flight waits for the draft edit instead of cancelling with null.
  fireEvent.click(screen.getByText('Dismiss popover'));
  expect(resolve).not.toHaveBeenCalled();

  await act(async () => {
    finishResetResolve(routed({
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      model: 'gemini-4-neon',
      effort: 'high',
    }));
  });
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    agentKind: 'acp',
    effort: 'high',
    fastMode: false,
    modelGroup: 'src:agy-neon',
  }));
});

it('cancels immediately on Escape and does not let an older close wait clobber a newer group pick', async () => {
  let finishResetResolve!: (value: ModelGroupResolveResult) => void;
  let finishGroupResolve!: (value: ModelGroupResolveResult) => void;
  resolveGroup
    .mockImplementationOnce(() => new Promise((done) => { finishResetResolve = done; }))
    .mockImplementationOnce(() => new Promise((done) => { finishGroupResolve = done; }));
  render(<PluginModelPickerHost />);
  act(() => push({
    ...popover,
    initial: {
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      model: 'gemini-4-neon',
      effort: 'medium',
      fastMode: false,
      modelGroup: 'src:agy-neon',
    },
  }));
  fireEvent.click(screen.getByText('Reset merged route effort'));
  fireEvent.click(screen.getByText('Dismiss popover'));
  // Choosing another model group while close() is waiting on the old draft edit must win.
  fireEvent.click(screen.getByText('PR跟进'));
  await act(async () => {
    finishResetResolve(routed({
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      model: 'gemini-4-neon',
      effort: 'high',
    }));
  });
  expect(resolve).not.toHaveBeenCalled();

  // Pressing Escape supersedes any in-flight resolution immediately with null.
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null));
  await act(async () => {
    finishGroupResolve(routed({
      agentKind: 'codex',
      providerId: 'openai-a',
      model: 'gpt-6.2-sol',
      effort: 'high',
    }));
  });
  expect(resolve).toHaveBeenCalledTimes(1);
});
