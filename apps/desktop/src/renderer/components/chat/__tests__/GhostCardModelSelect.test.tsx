// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelGroupsConfig, ModelGroupResolveResult } from '../../../../shared/modelGroups';
import type { GhostCardModelSelection } from '../../../../shared/ghost';
import { ModelGroupsPickerSection } from '../../new-chat/ModelGroupsPickerSection';
import { GhostCardModelSelect } from '../GhostCardModelSelect';

const mocks = vi.hoisted(() => ({
  previewModelGroup: vi.fn<(...args: unknown[]) => Promise<ModelGroupResolveResult | null>>(),
  resolveDeviceModelGroup: vi.fn<(...args: unknown[]) => Promise<ModelGroupResolveResult | null>>(),
  useModelGroups: vi.fn<(enabled?: boolean) => { config: ModelGroupsConfig }>(),
  useDeviceModelGroups: vi.fn<(deviceId: string | null, enabled?: boolean) => { config: ModelGroupsConfig; read: () => void }>(),
  lastSelectorProps: null as Record<string, unknown> | null,
  toastError: vi.fn(),
  groupsConfig: {
    routes: [
      { id: 'pr-follow', name: 'PR跟进', strategy: 'order', candidates: [] },
      { id: 'mr-follow', name: 'MR跟进', strategy: 'order', candidates: [] },
    ],
  } as unknown as ModelGroupsConfig,
  remoteGroupsConfig: {
    routes: [
      { id: 'src:auto:openai:gpt-6.2-sol', name: 'GPT-6.2-Sol', strategy: 'expiring', candidates: [], parent: { id: 'auto:openai', name: 'OpenAI', model: 'gpt-6.2-sol' } },
    ],
  } as unknown as ModelGroupsConfig,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({
  toast: { error: mocks.toastError },
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner-a' }),
}));
vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  previewModelGroup: mocks.previewModelGroup,
  useModelGroups: (enabled?: boolean) => mocks.useModelGroups(enabled),
}));
vi.mock('@/features/model-groups/remoteModelGroups', () => ({
  resolveDeviceModelGroup: mocks.resolveDeviceModelGroup,
  useDeviceModelGroups: (deviceId: string | null, enabled?: boolean) => mocks.useDeviceModelGroups(deviceId, enabled),
}));
vi.mock('@/components/new-chat/modelPickerPreferences', () => ({
  useTransientModelPickerPreferences: () => ({}),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({
  useModelPickerAgents: () => ['codex', 'claude-code'],
}));
vi.mock('@/hooks/usePluginModelPickerEngines', () => ({
  usePluginModelPickerEngines: () => undefined,
}));
vi.mock('@/components/new-chat/ModelRouteSelector', () => ({
  ModelRouteSelectorContent: (
    props: ComponentProps<typeof import('@/components/new-chat/ModelRouteSelector').ModelRouteSelectorContent>,
  ) => {
    mocks.lastSelectorProps = props as unknown as Record<string, unknown>;
    const [groupsOnly, showGroupsOnly] = useState(false);
    return (
      <div>
        <button type="button" onClick={() => showGroupsOnly(true)}>Model groups</button>
        {props.modelGroups ? (
          <ModelGroupsPickerSection
            key={groupsOnly ? 'groups' : 'all'}
            picker={props.modelGroups}
            query=""
            onPicked={() => props.onDismiss?.()}
            variant={groupsOnly ? undefined : 'all'}
          />
        ) : null}
        {props.modelGroups?.onPickMerged ? (
          <button
            type="button"
            onClick={() => {
              void Promise.resolve(
                props.modelGroups!.onPickMerged!(
                  { type: 'route', id: 'src:auto:openai:gpt-6.2-sol' },
                  { effort: 'xhigh', fastMode: 'ultrafast' },
                ),
              ).then((picked) => {
                if (picked !== false) props.onDismiss?.();
              });
            }}
          >
            Pick merged route
          </button>
        ) : null}
        <button type="button" onClick={() => props.onDismiss?.()}>
          Dismiss
        </button>
      </div>
    );
  },
}));

const initial: GhostCardModelSelection = {
  agentKind: 'codex',
  providerId: 'openai-a',
  model: 'gpt-6.2-sol',
  effort: 'xhigh',
  fastMode: false,
};

beforeEach(() => {
  mocks.previewModelGroup.mockReset();
  mocks.resolveDeviceModelGroup.mockReset();
  mocks.useModelGroups.mockReset().mockReturnValue({ config: mocks.groupsConfig });
  mocks.useDeviceModelGroups.mockReset().mockReturnValue({ config: mocks.remoteGroupsConfig, read: vi.fn() });
  mocks.lastSelectorProps = null;
  mocks.toastError.mockReset();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('waits for model group preview and dispatches the resolved route with modelGroup before closing', async () => {
  let finishPreview!: (result: ModelGroupResolveResult) => void;
  mocks.previewModelGroup.mockImplementationOnce(
    () => new Promise((resolve) => { finishPreview = resolve; }),
  );
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(
    <GhostCardModelSelect
      rect={{ top: 0, left: 0, width: 160, height: 30 }}
      initial={initial}
      onSelect={onSelect}
      onClose={onClose}
    />,
  );

  fireEvent.click(screen.getByText('PR跟进'));
  expect(onClose).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();

  await act(async () => {
    finishPreview({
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

  await waitFor(() => {
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      agentKind: 'codex',
      providerId: 'openai-a',
      model: 'gpt-6.2-sol',
      effort: 'high',
      fastMode: false,
      modelGroup: 'pr-follow',
    });
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('dispatches only the latest model group when the user changes category during preview', async () => {
  let finishFirst!: (result: ModelGroupResolveResult) => void;
  let finishSecond!: (result: ModelGroupResolveResult) => void;
  mocks.previewModelGroup
    .mockImplementationOnce(() => new Promise((done) => { finishFirst = done; }))
    .mockImplementationOnce(() => new Promise((done) => { finishSecond = done; }));
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(
    <GhostCardModelSelect
      rect={{ top: 0, left: 0, width: 160, height: 30 }}
      initial={initial}
      onSelect={onSelect}
      onClose={onClose}
    />,
  );

  fireEvent.click(screen.getByText('PR跟进'));
  fireEvent.click(screen.getByText('Model groups'));
  fireEvent.click(screen.getByText('MR跟进'));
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
  await act(async () => finishFirst(routed));
  expect(onSelect).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();

  await act(async () => finishSecond({
    ...routed,
    groupName: 'MR跟进',
    route: { ...routed.route, model: 'second-model' },
  }));
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    modelGroup: 'mr-follow',
    model: 'second-model',
  }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('keeps the picker open with an error toast when the selected model group cannot be routed', async () => {
  mocks.previewModelGroup.mockResolvedValueOnce({ outcome: 'unavailable', groupName: 'PR跟进', trace: [] });
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(
    <GhostCardModelSelect
      rect={{ top: 0, left: 0, width: 160, height: 30 }}
      initial={initial}
      onSelect={onSelect}
      onClose={onClose}
    />,
  );

  await act(async () => {
    fireEvent.click(screen.getByText('PR跟进'));
  });

  expect(mocks.toastError).toHaveBeenCalledWith('chat.ghostCall.modelSelectFailed');
  expect(onSelect).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it('ignores a late preview resolution if the popover was dismissed while resolving', async () => {
  let finishPreview!: (result: ModelGroupResolveResult) => void;
  mocks.previewModelGroup.mockImplementationOnce(
    () => new Promise((resolve) => { finishPreview = resolve; }),
  );
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(
    <GhostCardModelSelect
      rect={{ top: 0, left: 0, width: 160, height: 30 }}
      initial={initial}
      onSelect={onSelect}
      onClose={onClose}
    />,
  );

  fireEvent.click(screen.getByText('PR跟进'));
  fireEvent.click(screen.getByText('Dismiss'));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onSelect).not.toHaveBeenCalled();

  await act(async () => {
    finishPreview({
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

  expect(onSelect).not.toHaveBeenCalled();
  expect(mocks.toastError).not.toHaveBeenCalled();
});

it('resolves merged provider routes with effort/fastMode context via previewModelGroup before closing', async () => {
  mocks.previewModelGroup.mockResolvedValueOnce({
    outcome: 'routed',
    groupName: 'GPT-6.2-Sol',
    route: {
      agentKind: 'codex',
      providerId: 'openai-b',
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      fastMode: 'ultrafast',
    },
    modelName: 'GPT-6.2-Sol',
    sourceName: 'OpenAI',
    why: 'expiring',
    quota: null,
    trace: [],
  });
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(
    <GhostCardModelSelect
      rect={{ top: 0, left: 0, width: 160, height: 30 }}
      initial={initial}
      onSelect={onSelect}
      onClose={onClose}
    />,
  );

  fireEvent.click(screen.getByText('Pick merged route'));

  await waitFor(() => {
    expect(mocks.previewModelGroup).toHaveBeenCalledWith(
      { type: 'route', id: 'src:auto:openai:gpt-6.2-sol' },
      { effort: 'xhigh', fastMode: 'ultrafast' },
    );
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      agentKind: 'codex',
      providerId: 'openai-b',
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      fastMode: 'ultrafast',
      modelGroup: 'src:auto:openai:gpt-6.2-sol',
    });
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('runs remote card model selection in the card host frame and dry-run resolves on that host', async () => {
  mocks.resolveDeviceModelGroup.mockResolvedValueOnce({
    outcome: 'routed',
    groupName: 'GPT-6.2-Sol',
    route: {
      agentKind: 'codex',
      providerId: 'openai-host',
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      fastMode: true,
    },
    modelName: 'GPT-6.2-Sol',
    sourceName: 'OpenAI',
    why: 'expiring',
    quota: null,
    trace: [],
  });
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(
    <GhostCardModelSelect
      rect={{ top: 0, left: 0, width: 160, height: 30 }}
      deviceId="host-a"
      initial={initial}
      onSelect={onSelect}
      onClose={onClose}
    />,
  );

  expect(mocks.useModelGroups).toHaveBeenCalledWith(false);
  expect(mocks.useDeviceModelGroups).toHaveBeenCalledWith('host-a', true);
  expect(mocks.lastSelectorProps?.deviceId).toBe('host-a');

  fireEvent.click(screen.getByText('Pick merged route'));

  await waitFor(() => {
    expect(mocks.previewModelGroup).not.toHaveBeenCalled();
    expect(mocks.resolveDeviceModelGroup).toHaveBeenCalledWith(
      'host-a',
      { type: 'route', id: 'src:auto:openai:gpt-6.2-sol' },
      { effort: 'xhigh', fastMode: 'ultrafast' },
      undefined,
      { dryRun: true },
    );
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      agentKind: 'codex',
      providerId: 'openai-host',
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      fastMode: true,
      modelGroup: 'src:auto:openai:gpt-6.2-sol',
    });
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});
