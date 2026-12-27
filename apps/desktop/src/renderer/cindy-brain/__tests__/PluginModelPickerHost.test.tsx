// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { PluginModelPickerHost } from '../PluginModelPickerHost';
import type { PluginModelPickerPresentation } from '../../../shared/pluginModelPicker';
import type { ModelGroupResolveResult, ModelGroupsConfig } from '../../../shared/modelGroups';
import { ModelGroupsPickerSection } from '@/components/new-chat/ModelGroupsPickerSection';
import { EffortQuickMenuPopover } from '@/components/new-chat/EffortQuickMenu';
import { UnifiedFlyoutHost } from '@/components/new-chat/UnifiedFlyoutHost';
import zh from '../../i18n/locales/zh-CN/common.json';

const lazyViews = vi.hoisted(() => ({ pending: undefined as Promise<void> | undefined }));
vi.mock('../PluginModelPickerViews', async importOriginal => {
  const views = await importOriginal<typeof import('../PluginModelPickerViews')>();
  return {
    ...views,
    PluginModelPickerPresentationView: (props: ComponentProps<typeof views.PluginModelPickerPresentationView>) => {
      if (lazyViews.pending) throw lazyViews.pending;
      return <views.PluginModelPickerPresentationView {...props} />;
    },
  };
});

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
    const [submenu, setSubmenu] = useState<{ kind: 'effort' | 'flyout'; anchor: HTMLElement }>();
    const flyout = useRef<HTMLDivElement>(null);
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
          ) : null}
        </>
      ) : null}
      <button onClick={(event) => setSubmenu({ kind: 'effort', anchor: event.currentTarget })}>Open effort submenu</button>
      <button onClick={(event) => setSubmenu({ kind: 'flyout', anchor: event.currentTarget })}>Open configuration submenu</button>
      {submenu?.kind === 'effort' && (
        <EffortQuickMenuPopover anchor={submenu.anchor} label="Effort submenu" onClose={() => setSubmenu(undefined)}>
          <button type="button">Submenu option</button>
        </EffortQuickMenuPopover>
      )}
      {submenu?.kind === 'flyout' && (
        <UnifiedFlyoutHost anchorEl={submenu.anchor} panelElement={null} flyoutRef={flyout} onDismiss={() => setSubmenu(undefined)}>
          <button type="button">Submenu option</button>
        </UnifiedFlyoutHost>
      )}
      <button onClick={() => props.onDismiss?.()}>Dismiss popover</button>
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

async function openPicker(next: PluginModelPickerPresentation): Promise<void> {
  await act(async () => {
    push(next);
    await import("../PluginModelPickerViews");
  });
}

const nativeAnchor = {
  guestId: 42, rect: { x: 10, y: 12, width: 40, height: 20 },
  nativeSlot: { generation: 7, bounds: { x: 80, y: 40, width: 400, height: 240 } },
};

it('cancels a native request before the picker view finishes loading', async () => {
  const loading = Promise.withResolvers<void>();
  lazyViews.pending = loading.promise;
  const release = () => { lazyViews.pending = undefined; loading.resolve(); };
  const interruptions = [
    () => fireEvent.pointerDown(document.body),
    () => fireEvent.keyDown(document.body, { key: 'Escape' }),
    () => fireEvent.scroll(document),
    () => fireEvent.resize(window),
  ];
  try {
    render(<PluginModelPickerHost />);
    for (const [index, interrupt] of interruptions.entries()) {
      const requestId = `loading-${index}`;
      act(() => push({ ...request, requestId, pageAnchor: nativeAnchor }));
      expect(screen.queryByText('Choose model')).toBeNull();
      interrupt();
      if (index < interruptions.length - 1) act(() => dismiss({ requestId }));
    }
    expect(resolve.mock.calls).toEqual(interruptions.map((_, index) => [`loading-${index}`, null]));
    await act(async () => {
      release();
      await import('../PluginModelPickerViews');
    });
    expect(screen.queryByText('Choose model')).toBeNull();
  } finally {
    release();
  }
});

it("registers model picker request and dismiss listeners synchronously on mount before lazy views load", async () => {
  render(<PluginModelPickerHost />);
  expect(push).toBeTypeOf("function");
  expect(dismiss).toBeTypeOf("function");
  act(() => {
    push({ ...request, requestId: "early-dismissed" });
    dismiss({ requestId: "early-dismissed" });
  });
  expect(screen.queryByText("为插件「示例插件」选择模型")).toBeNull();
  act(() => push(request));
  expect(await screen.findByText("为插件「示例插件」选择模型", {}, { timeout: 5000 })).toBeTruthy();
});

it('keeps the full configuration as a draft until the user confirms, then returns it to Host', async () => {
  render(<PluginModelPickerHost />);
  await openPicker(request);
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
  await openPicker(request);
  fireEvent.click(screen.getByRole('button', { name: zh.commonUi.confirmDialog.cancel }));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null));
  act(() => dismiss({ requestId: 'request' }));
  await waitFor(() => expect(screen.queryByText('为插件「示例插件」选择模型')).toBeNull());
  await openPicker(request);
  expect(screen.queryByText('为插件「示例插件」选择模型')).toBeNull();
});

it('keeps the choice editable and reports an unavailable source after Host rejects it', async () => {
  resolve.mockResolvedValue({ handled: true, accepted: false });
  render(<PluginModelPickerHost />);
  await openPicker(request);
  fireEvent.click(screen.getByText('Choose model'));
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await screen.findByText(zh.settings.ghosts.modelPicker.unavailable);
  expect(screen.getByText('Choose model')).toBeTruthy();
});

it('returns remote selections through the original view without calling local plugin IPC', async () => {
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, deviceId: 'other-computer', remoteViewId: 'remote-view' });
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
  await openPicker(request);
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

it('returns the selected share location with the confirmed model', async () => {
  selectedLocation = 'share:fixture';
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, allowRemote: true });
  fireEvent.click(screen.getByText('Choose model'));
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('request', expect.objectContaining({
    agentDeviceId: 'share:fixture', providerId: 'chosen-provider', model: 'chosen-model',
  })));
});

it('opens the shared selector at the plugin button and returns the full choice without a dialog', async () => {
  selectedLocation = 'share:fixture';
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, allowRemote: true, pageAnchor: {
    guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 },
  } });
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
  await openPicker({ ...request, pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } } });
  fireEvent.click(screen.getByText('Choose model'));
  await screen.findByText(zh.settings.ghosts.modelPicker.unavailable);
  expect(screen.getByText('Choose model')).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() => expect(resolve).toHaveBeenLastCalledWith('request', null));
});

it('cancels during remote validation and ignores the superseded response', async () => {
  let finishValidation!: (value: { handled: boolean; accepted: boolean }) => void;
  resolve.mockImplementationOnce(() => new Promise((done) => { finishValidation = done; }));
  selectedLocation = 'share:fixture';
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, allowRemote: true, pageAnchor: {
    guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 },
  } });
  fireEvent.click(screen.getByText('Choose model'));
  expect(resolve).toHaveBeenCalledWith('request', expect.objectContaining({ agentDeviceId: 'share:fixture' }));
  await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' }); });
  expect(resolve).toHaveBeenLastCalledWith('request', null);
  await act(async () => { finishValidation({ handled: false, accepted: false }); });
  expect(screen.queryByText(zh.settings.ghosts.modelPicker.unavailable)).toBeNull();
});

it('cancels when the originating plugin page is gone instead of opening on a different page', async () => {
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, pageAnchor: { guestId: 99, rect: { x: 20, y: 30, width: 160, height: 32 } } });
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('request', null));
  expect(screen.queryByText('Choose model')).toBeNull();
});

it('returns a confirmed plugin engine (acp) selection with effort and run location', async () => {
  selectedLocation = 'mac-mini';
  render(<PluginModelPickerHost />);
  await openPicker({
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
  });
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
  await openPicker({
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
  });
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

it('waits for model group resolution in popover instead of cancelling on synchronous dismiss', async () => {
  let finishResolve!: (value: ModelGroupResolveResult) => void;
  modelGroupMocks.resolveModelGroup.mockImplementationOnce(
    () => new Promise((done) => { finishResolve = done; }),
  );
  render(<PluginModelPickerHost />);
  await openPicker({
    ...request,
    pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } },
  });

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
  await openPicker({
    ...request,
    initial: { agentKind: 'codex', providerId: 'openai-a', model: 'old-model', effort: '', fastMode: false },
    ...(surface === 'popover' ? { pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } } } : {}),
  });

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
  await openPicker({
    ...request,
    pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } },
    clearOption: { label: '跟随当前任务', selected: false },
  });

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
  await openPicker({
    ...request,
    pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } },
  });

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
const routed = (route: Extract<ModelGroupResolveResult, { outcome: 'routed' }>['route']): ModelGroupResolveResult => ({
  outcome: 'routed', groupName: 'Fast', route, modelName: 'm', sourceName: 's', why: 'order', quota: null, trace: [],
});
const popover = { ...request, allowRemote: true, pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } } };

it('returns a smart route chosen in the popover with its picked source instead of cancelling', async () => {
  let finishRoute!: (value: ModelGroupResolveResult) => void;
  resolveGroup.mockImplementationOnce(() => new Promise((done) => { finishRoute = done; }));
  render(<PluginModelPickerHost />);
  await openPicker(popover);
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
  await openPicker(popover);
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
  await openPicker({ ...popover, allowRemote: false });
  fireEvent.click(screen.getByText('PR跟进'));
  await screen.findByText(zh.settings.ghosts.modelPicker.unavailable);
  expect(resolve).not.toHaveBeenCalled();
  expect(resolveGroup).toHaveBeenCalledWith({ type: 'route', id: 'pr-follow' }, undefined, { agentDeviceId: null });
  fireEvent.click(screen.getByText('Dismiss popover'));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null));
});

it('keeps a merged provider route on the dialog draft until the user confirms', async () => {
  resolveGroup.mockResolvedValueOnce(routed({ agentKind: 'codex', providerId: 'openai', model: 'gpt-6', effort: 'high' }));
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, allowRemote: true });
  fireEvent.click(screen.getByText('Choose merged route model'));
  await waitFor(() => expect(resolveGroup).toHaveBeenCalled());
  expect(resolve).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    providerId: 'openai', model: 'gpt-6', agentKind: 'codex', effort: 'high', fastMode: false, modelGroup: 'src:opus',
  }));
});

it('waits for a route pick before confirming and ignores a pick overtaken by a newer choice', async () => {
  let finishRoute!: (value: ModelGroupResolveResult) => void;
  resolveGroup.mockImplementationOnce(() => new Promise((done) => { finishRoute = done; }));
  render(<PluginModelPickerHost />);
  await openPicker({
    ...request,
    allowRemote: true,
    initial: { agentKind: 'codex', providerId: 'old-provider', model: 'old-model', effort: 'low', fastMode: false },
  });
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
  resolve.mockResolvedValue({ handled: true, accepted: false });
  render(<PluginModelPickerHost />);
  await openPicker(popover);
  fireEvent.click(screen.getByText('PR跟进'));
  fireEvent.click(screen.getByText('Choose model'));
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
  await act(async () => {
    finishRoute(routed({ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', effort: 'max' }));
  });
  expect(resolve).toHaveBeenCalledExactlyOnceWith('request', expect.objectContaining({ model: 'chosen-model' }));
});

it('anchors native model selection without a webview and cancels on host scroll', async () => {
  guest.remove();
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, pageAnchor: {
    guestId: 42, rect: { x: 10, y: 12, width: 40, height: 20 }, zoomFactor: 1.2,
    nativeSlot: { generation: 7, bounds: { x: 80, y: 40, width: 400, height: 240 } },
  } });
  const panel = await screen.findByText('Choose model');
  expect(document.querySelector('[aria-hidden][style*="left: 92px"]')).not.toBeNull();
  fireEvent.scroll(panel);
  expect(resolve).not.toHaveBeenCalled();
  fireEvent.scroll(document);
  fireEvent.resize(window);
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null));
});

it('cancels native selection on an outside press even after an unconfirmed draft edit', async () => {
  guest.remove();
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, pageAnchor: {
    guestId: 42, rect: { x: 10, y: 12, width: 40, height: 20 },
    nativeSlot: { generation: 7, bounds: { x: 80, y: 40, width: 400, height: 240 } },
  } });
  fireEvent.click(await screen.findByText('Adjust plugin engine effort'));
  expect(resolve).not.toHaveBeenCalled();
  fireEvent.pointerDown(document.body, { pointerType: 'mouse' });
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null));
});


it.each(['effort', 'configuration'] as const)('keeps the native picker open inside the %s portal only', async submenu => {
  guest.remove();
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, pageAnchor: nativeAnchor });
  const opener = await screen.findByText(`Open ${submenu} submenu`);
  fireEvent.click(opener);
  const option = await screen.findByText('Submenu option');
  const mainPanel = opener.closest('[data-plugin-model-picker]');
  expect(mainPanel?.contains(option)).toBe(false);
  fireEvent.pointerDown(option, { pointerType: 'mouse' });
  fireEvent.click(option);
  fireEvent.scroll(option);
  expect(resolve).not.toHaveBeenCalled();
  const unrelated = document.createElement('div');
  unrelated.setAttribute('data-plugin-model-picker', 'other-request');
  document.body.appendChild(unrelated);
  try {
    if (submenu === 'effort') fireEvent.pointerDown(unrelated, { pointerType: 'mouse' });
    else fireEvent.scroll(unrelated);
    expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null);
  } finally {
    unrelated.remove();
  }
});


it('keeps native selection retryable after cancellation and local validation are declined', async () => {
  const validation = Promise.withResolvers<{ handled: boolean; accepted: boolean }>();
  const cancellation = Promise.withResolvers<{ handled: boolean; accepted: boolean }>();
  resolve.mockReturnValueOnce(validation.promise).mockReturnValueOnce(cancellation.promise);
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, pageAnchor: nativeAnchor });
  fireEvent.click(await screen.findByText('Choose model'));
  expect(resolve).toHaveBeenCalledWith('request', expect.objectContaining({ model: 'chosen-model' }));
  fireEvent.pointerDown(document.body);
  expect(resolve).toHaveBeenLastCalledWith('request', null);
  await act(async () => {
    cancellation.resolve({ handled: false, accepted: false });
    validation.resolve({ handled: true, accepted: false });
  });
  const selection = screen.getByText('Choose model');
  expect(screen.getByText(zh.settings.ghosts.modelPicker.unavailable)).toBeTruthy();
  fireEvent.click(selection);
  expect(resolve).toHaveBeenCalledTimes(3);
  expect(resolve).toHaveBeenLastCalledWith('request', expect.objectContaining({ model: 'chosen-model' }));
});

it('shares one in-flight native cancellation between Escape and an outside press', async () => {
  const cancellation = Promise.withResolvers<{ handled: boolean; accepted: boolean }>();
  resolve.mockReturnValueOnce(cancellation.promise);
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, pageAnchor: nativeAnchor });
  const selection = await screen.findByText('Choose model');
  fireEvent.keyDown(selection, { key: 'Escape' });
  expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null);
  fireEvent.pointerDown(document.body);
  expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null);
  await act(async () => cancellation.resolve({ handled: false, accepted: false }));
  expect(screen.getByText('Choose model')).toBeTruthy();
  fireEvent.pointerDown(document.body);
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
  expect(resolve).toHaveBeenLastCalledWith('request', null);
  await waitFor(() => expect(screen.queryByText('Choose model')).toBeNull());
});

it.each([false, true])('suppresses lazy presentation while cancelling and ignores a late rejection after dismissal=%s', async replaced => {
  const loading = Promise.withResolvers<void>();
  const cancellation = Promise.withResolvers<{ handled: boolean; accepted: boolean }>();
  const release = () => { lazyViews.pending = undefined; loading.resolve(); };
  lazyViews.pending = loading.promise;
  resolve.mockReturnValueOnce(cancellation.promise);
  try {
    render(<PluginModelPickerHost />);
    act(() => push({ ...request, pageAnchor: nativeAnchor }));
    fireEvent.scroll(document);
    expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null);
    await act(async () => {
      release();
      await import('../PluginModelPickerViews');
    });
    expect(screen.queryByText('Choose model')).toBeNull();
    if (replaced) {
      act(() => dismiss({ requestId: 'request' }));
      await openPicker({ ...request, requestId: 'replacement', pageAnchor: nativeAnchor });
    }
    await act(async () => cancellation.reject(Error('Cancellation failed')));
    fireEvent.click(await screen.findByText('Choose model'));
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenLastCalledWith(replaced ? 'replacement' : 'request', expect.objectContaining({ model: 'chosen-model' }));
    if (replaced) {
      act(() => dismiss({ requestId: 'replacement' }));
      expect(screen.queryByText('Choose model')).toBeNull();
    }
  } finally {
    release();
    cancellation.resolve({ handled: false, accepted: false });
  }
});

it('allows the same native request to retry if its cancellation IPC throws', async () => {
  resolve.mockImplementationOnce(() => { throw Error('Cancellation IPC failed'); });
  render(<PluginModelPickerHost />);
  await openPicker({ ...request, pageAnchor: nativeAnchor });
  await screen.findByText('Choose model');
  await act(async () => { fireEvent.pointerDown(document.body); });
  expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null);
  expect(screen.getByText('Choose model')).toBeTruthy();
  fireEvent.pointerDown(document.body);
  await waitFor(() => expect(resolve.mock.calls).toEqual([['request', null], ['request', null]]));
  await waitFor(() => expect(screen.queryByText('Choose model')).toBeNull());
});
