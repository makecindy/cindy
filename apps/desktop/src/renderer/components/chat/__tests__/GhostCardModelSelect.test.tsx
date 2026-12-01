// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：真实渲染 GhostCardModelSelect + ModelGroupsPickerSection，验证用户点击智能路由（模型组）
 *   后能把解析出的具体候选连同 modelGroup 一并交回 onSelect 再收起；组不可用时保留弹窗并提示失败；解析期间取消不会迟到派发。
 * - Bug／规则依据：2026-12-01 PR 设置弹窗内选模型组无反应（ModelGroupsPickerSection 同步 onPicked 先于 previewModelGroup 触发 close）；model-groups.md §6。
 * - 现有覆盖缺口：RemoteCardPrompt.test.tsx 与 MailCardEditor.test.tsx 均把 GhostCardModelSelect mock 为占位组件，未覆盖真实组件选模型组时序。
 * - 最小失败输入：带初始模型的 GhostCardModelSelect + 异步 resolve 的 previewModelGroup + 点击一条模型组行。
 * - tier：unit（纯 jsdom 渲染与进程内 mock，无真实 I/O）。
 * - 单独运行耗时：2.08s（2026-12-01）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelGroupsConfig, ModelGroupResolveResult } from '../../../../shared/modelGroups';
import type { GhostCardModelSelection } from '../../../../shared/ghost';
import { ModelGroupsPickerSection } from '../../new-chat/ModelGroupsPickerSection';
import { GhostCardModelSelect } from '../GhostCardModelSelect';

const mocks = vi.hoisted(() => ({
  previewModelGroup: vi.fn<() => Promise<ModelGroupResolveResult | null>>(),
  toastError: vi.fn(),
  groupsConfig: {
    routes: [
      { id: 'pr-follow', name: 'PR跟进', strategy: 'order', candidates: [] },
      { id: 'mr-follow', name: 'MR跟进', strategy: 'order', candidates: [] },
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
  useModelGroups: () => ({ config: mocks.groupsConfig }),
}));
vi.mock('@/components/new-chat/modelPickerPreferences', () => ({
  useTransientModelPickerPreferences: () => ({}),
}));
vi.mock('@/features/provider-share/useProviderShareAgentDevices', () => ({
  useProviderShareAgentDevices: () => ({ devices: [] }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({
  useModelPickerAgents: () => ['codex', 'claude-code'],
}));
vi.mock('@/hooks/useControllableDevices', () => ({
  useSelectableDevices: () => ({ devices: [] }),
}));
vi.mock('@/hooks/usePluginModelPickerEngines', () => ({
  usePluginModelPickerEngines: () => undefined,
}));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelectorContent: (
    props: ComponentProps<typeof import('@/components/new-chat/ModelSelector').ModelSelectorContent>,
  ) => {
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
