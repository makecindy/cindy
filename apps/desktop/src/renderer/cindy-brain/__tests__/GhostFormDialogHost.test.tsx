// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhostFormSpec } from '../../../shared/ghostForm';
import type { ModelGroupResolveResult, ModelGroupsConfig } from '../../../shared/modelGroups';
import { GhostFormDialogHost } from '../GhostFormDialogHost';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  toastError: vi.fn(),
  resolveModelGroup: vi.fn<() => Promise<ModelGroupResolveResult | null>>(),
  modelGroupsConfig: {
    routes: [{ id: 'pr-follow', name: 'PR跟进', strategy: 'order', candidates: [] }],
  } as unknown as ModelGroupsConfig,
  lastModelProps: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: mocks.toastError },
}));

vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  resolveModelGroup: (...args: unknown[]) => mocks.resolveModelGroup(...(args as [])),
  useModelGroups: () => ({ config: mocks.modelGroupsConfig }),
}));

vi.mock('@/hooks/useAvailableAgents', () => ({
  useModelPickerAgents: () => ['codex', 'claude-code'],
}));

vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ leadAgentDeviceId: null, devices: [{ deviceId: 'mac-mini', name: 'Mac mini' }] }),
}));

vi.mock('@/hooks/usePluginEngines', () => ({
  usePluginEngines: () => [
    { key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', name: 'Antigravity', models: [{ id: 'gemini-4', displayName: 'Gemini 4' }] },
  ],
  findPluginEngine: (engines: Array<{ providerId: string }>, providerId: string) =>
    engines.find((e) => e.providerId === providerId),
}));

vi.mock('@/hooks/usePluginModelPickerEngines', () => ({
  usePluginModelPickerEngines: (opts: {
    allowRemote: boolean;
    onSelect: (sel: Record<string, unknown>) => unknown;
    onSelectEffort?: (sel: Record<string, unknown>) => unknown;
  }) => ({
    allowRemote: opts.allowRemote,
    onSelect: opts.onSelect,
    onSelectEffort: opts.onSelectEffort,
  }),
}));

vi.mock('@/components/new-chat/modelPickerPreferences', () => ({
  useTransientModelPickerPreferences: () => ({ transient: true }),
}));

vi.mock('@/components/new-chat/ModelRouteSelector', () => ({
  ModelRouteSelector: (props: Record<string, unknown>) => {
    mocks.lastModelProps.push(props);
    const fallback = props.fallbackOption as { active: boolean; label: string; onSelect: () => void } | undefined;
    const onUnifiedSelect = props.onUnifiedSelect as (sel: Record<string, unknown>) => void;
    const onEffortChange = props.onEffortChange as (effort: string) => void;
    const onFastModeChange = props.onFastModeChange as (fast: boolean | 'ultrafast') => void;
    const pluginEngines = props.pluginEngines as { onSelect: (sel: Record<string, unknown>) => void } | undefined;
    const modelGroups = props.modelGroups as {
      onSelect: (sel: { type: 'route'; id: string }) => Promise<boolean>;
    } | undefined;
    const fieldId = props.id as string | undefined;
    const ariaContext = props.ariaContext as string | undefined;
    return (
      <div data-testid={`model-field-${ariaContext ?? ''}`} data-purpose={String(props.purpose)} data-ssh-remote={String(props.sshRemote)}>
        <button
          id={fieldId}
          type="button"
          aria-label={ariaContext}
          aria-invalid={props['aria-invalid'] as boolean | undefined}
          onClick={() =>
            onUnifiedSelect({
              engine: 'codex',
              providerId: 'openai',
              modelId: 'gpt-5.4',
              effort: 'high',
              fast: false,
              agentDevice: props.sshRemote ? null : { deviceId: 'mac-mini', name: 'Mac mini' },
            })
          }
        >
          {fallback?.active ? fallback.label : String(props.modelId || props.placeholder || 'select')}
        </button>
        <button type="button" onClick={() => onEffortChange('xhigh')}>
          set-effort-{ariaContext}
        </button>
        <button type="button" onClick={() => onFastModeChange('ultrafast')}>
          set-fast-{ariaContext}
        </button>
        {fallback ? (
          <button type="button" onClick={() => fallback.onSelect()}>
            clear-{ariaContext}
          </button>
        ) : null}
        {pluginEngines ? (
          <button
            type="button"
            onClick={() =>
              pluginEngines.onSelect({
                providerId: 'acp-plugin:antigravity:agy',
                modelId: 'default',
                effort: 'medium',
                deviceId: 'mac-mini',
              })
            }
          >
            pick-acp-{ariaContext}
          </button>
        ) : null}
        {modelGroups ? (
          <button type="button" onClick={() => void modelGroups.onSelect({ type: 'route', id: 'pr-follow' })}>
            pick-group-{ariaContext}
          </button>
        ) : null}
      </div>
    );
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) => (args && Object.keys(args).length ? `${key}:${JSON.stringify(args)}` : key),
  }),
}));

const SPEC: GhostFormSpec = {
  title: '顾雍',
  description: '消息先对上是哪件事再交出去。',
  fields: [
    {
      type: 'list', key: 'topics', label: '要处理的事', hint: null, itemLabel: '事情', addText: '再加一件事', maxItems: 3, collapsed: false,
      fields: [{ type: 'text', key: 'what', label: '什么样的消息', hint: null, placeholder: null, required: true, maxLength: 60 }],
    },
  ],
  values: { topics: [{ id: 't1', what: '' }] },
  submitText: null,
  cancelText: null,
  action: { id: 'unfollow', text: '删除关注', danger: true, confirm: '确定删除关注?', icon: 'trash' },
};

describe('GhostFormDialogHost', () => {
  let push: ((payload: unknown) => void) | undefined;
  let dismiss: ((payload: { requestId: string }) => void) | undefined;
  const resolveForm = vi.fn();

  beforeEach(() => {
    mocks.confirm.mockReset();
    mocks.toastError.mockReset();
    mocks.resolveModelGroup.mockReset().mockResolvedValue(null);
    mocks.lastModelProps = [];
    resolveForm.mockReset().mockResolvedValue({ handled: true });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      ghosts: {
        onFormRequest: (callback: (payload: unknown) => void) => { push = callback; return () => { push = undefined; }; },
        onFormDismissed: (callback: (payload: { requestId: string }) => void) => { dismiss = callback; return () => { dismiss = undefined; }; },
        resolveForm,
      },
    };
  });

  afterEach(() => cleanup());

  const open = async (requestId = 'r1', spec: GhostFormSpec = SPEC) => {
    render(<GhostFormDialogHost />);
    act(() => push!({ requestId, ghostId: 'xd-feishu', ghostName: 'XD Feishu', spec }));
    await screen.findByRole('dialog', {}, { timeout: 5000 });
  };

  it('registers form request and dismiss listeners synchronously on mount before lazy dialog loads', async () => {
    render(<GhostFormDialogHost />);
    expect(push).toBeTypeOf('function');
    expect(dismiss).toBeTypeOf('function');
    act(() => {
      push!({ requestId: 'early-1', ghostId: 'xd-feishu', ghostName: 'XD Feishu', spec: SPEC });
      dismiss!({ requestId: 'early-1' });
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => push!({ requestId: 'early-2', ghostId: 'xd-feishu', ghostName: 'XD Feishu', spec: SPEC }));
    await screen.findByRole('dialog', {}, { timeout: 5000 });
    expect(screen.getByText('XD Feishu')).toBeTruthy();
  });

  it('必填项为空时保存被拦下并就地报错;新增一条时上一条收起成摘要,没填的新条目在保存时展开提示;回包带回已有条目 id', async () => {
    await open();
    expect(screen.getByText('XD Feishu')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.save' }));
    expect(resolveForm).not.toHaveBeenCalled();
    expect(screen.getByText('settings.ghosts.form.required')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('什么样的消息'), { target: { value: '让我提交 iOS 审核' } });
    fireEvent.click(screen.getByRole('button', { name: '再加一件事' }));
    expect(screen.getByRole('button', { name: /让我提交 iOS 审核/ }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getAllByLabelText('什么样的消息')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /让我提交 iOS 审核/ }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.save' }));
    expect(resolveForm).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /让我提交 iOS 审核/ }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('settings.ghosts.form.required')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('什么样的消息'), { target: { value: '报销' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.save' }));

    expect(resolveForm).toHaveBeenCalledWith('r1', {
      outcome: 'submit',
      values: { topics: [{ id: 't1', what: '让我提交 iOS 审核' }, { what: '报销' }] },
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('列表要求先收起(collapsed)时,只有一条也先显示摘要行,点开才编辑;已加满没有「添加」时焦点落在摘要行;保存照常带回条目 id', async () => {
    const list = SPEC.fields[0] as Extract<GhostFormSpec['fields'][number], { type: 'list' }>;
    await open('r1', { ...SPEC, fields: [{ ...list, collapsed: true, maxItems: 1 }], values: { topics: [{ id: 't1', what: '推进 Cindy 的 PR' }] } });
    const row = screen.getByRole('button', { name: /推进 Cindy 的 PR/ });
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByLabelText('什么样的消息')).toBeNull();
    expect(screen.queryByRole('button', { name: '再加一件事' })).toBeNull();
    expect(document.activeElement).toBe(row);

    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect((screen.getByLabelText('什么样的消息') as HTMLInputElement).value).toBe('推进 Cindy 的 PR');
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.save' }));
    expect(resolveForm).toHaveBeenCalledWith('r1', { outcome: 'submit', values: { topics: [{ id: 't1', what: '推进 Cindy 的 PR' }] } });
  });

  it('额外操作(图标按钮,读屏名字是文案)先过主机二次确认:点了取消不回包,确认后回 action;取消按钮回 cancel', async () => {
    await open();
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '删除关注' })); });
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: '删除关注', description: '确定删除关注?', confirmVariant: 'destructive' }),
      expect.objectContaining({ aborted: false }),
    );
    expect(resolveForm).not.toHaveBeenCalled();

    mocks.confirm.mockResolvedValueOnce(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '删除关注' })); });
    expect(resolveForm).toHaveBeenCalledWith('r1', { outcome: 'action' });

    cleanup();
    resolveForm.mockClear();
    await open('r2');
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.cancel' }));
    expect(resolveForm).toHaveBeenCalledWith('r2', { outcome: 'cancel' });
  });

  it('main 发来 dismissed(那边已超时结算)时直接收起并取消还开着的二次确认;旧确认迟到的点击不回包、不关掉新表单', async () => {
    await open();
    let confirmSignal: AbortSignal | undefined;
    let finishConfirm!: (ok: boolean) => void;
    mocks.confirm.mockImplementationOnce((_options: unknown, signal?: AbortSignal) => {
      confirmSignal = signal;
      return new Promise<boolean>((resolve) => { finishConfirm = resolve; });
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '删除关注' })); });
    act(() => dismiss!({ requestId: 'r1' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(confirmSignal?.aborted).toBe(true);

    act(() => push!({ requestId: 'r2', ghostId: 'xd-feishu', ghostName: 'XD Feishu', spec: SPEC }));
    await act(async () => { finishConfirm(true); });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(resolveForm).not.toHaveBeenCalled();
  });

  it('model 字段支持选模、改强度/速度、切回跟随默认、选插件引擎与智能路由，且必填拦截并展示列表摘要', async () => {
    const modelSpec: GhostFormSpec = {
      title: '顾雍',
      description: null,
      fields: [
        { type: 'model', key: 'requiredModel', label: '必填模型', hint: null, placeholder: '选一个模型', clearLabel: null, allowRemote: false, required: true },
        {
          type: 'list',
          key: 'topics',
          label: '要处理的事',
          hint: null,
          itemLabel: '事情',
          addText: '再加一件事',
          maxItems: 3,
          collapsed: false,
          fields: [
            { type: 'text', key: 'what', label: '什么样的消息', hint: null, placeholder: null, required: true, maxLength: 60 },
            { type: 'model', key: 'route', label: '覆盖模型', hint: null, placeholder: null, clearLabel: '跟随项目设置', allowRemote: true, required: false },
          ],
        },
      ],
      values: {
        requiredModel: null,
        topics: [
          { id: 't1', what: '提交 iOS 审核', route: null },
          {
            id: 't2',
            what: '发周报',
            route: { agentKind: 'acp', providerId: 'acp-plugin:unknown:engine', model: 'default', effort: '', fastMode: false },
          },
        ],
      },
      submitText: null,
      cancelText: null,
      action: null,
    };

    await open('rm1', modelSpec);

    expect(screen.getByTestId('model-field-必填模型').getAttribute('data-purpose')).toBe('one-shot');
    expect(screen.getByTestId('model-field-必填模型').getAttribute('data-ssh-remote')).toBe('true');
    expect(screen.getByRole('button', { name: /发周报/ }).textContent).toContain('newChat.pluginEngines.genericName');
    expect(screen.getByRole('button', { name: /发周报/ }).textContent).not.toContain('acp-plugin:');

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.save' }));
    expect(resolveForm).not.toHaveBeenCalled();
    expect(screen.getByText('settings.ghosts.form.required')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '必填模型' }));
    fireEvent.click(screen.getByRole('button', { name: 'set-effort-必填模型' }));
    fireEvent.click(screen.getByRole('button', { name: 'set-fast-必填模型' }));

    fireEvent.click(screen.getByRole('button', { name: /提交 iOS 审核/ }));
    expect(screen.getByTestId('model-field-覆盖模型').getAttribute('data-ssh-remote')).toBe('false');

    mocks.resolveModelGroup.mockResolvedValueOnce({ outcome: 'unavailable' } as unknown as ModelGroupResolveResult);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'pick-group-覆盖模型' })); });
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('settings.ghosts.modelPicker.unavailable'));

    mocks.resolveModelGroup.mockResolvedValueOnce({
      outcome: 'routed',
      route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-7', effort: 'high', fastMode: false, agentDeviceId: 'mac-mini' },
    } as unknown as ModelGroupResolveResult);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'pick-group-覆盖模型' })); });
    await waitFor(() => expect(screen.getByRole('button', { name: '覆盖模型' }).textContent).toBe('claude-opus-4-7'));

    fireEvent.click(screen.getByRole('button', { name: '提交 iOS 审核', expanded: true }));
    expect(screen.getByRole('button', { name: /提交 iOS 审核/, expanded: false }).textContent).toContain('PR跟进');

    fireEvent.click(screen.getByRole('button', { name: /提交 iOS 审核/, expanded: false }));
    fireEvent.click(screen.getByRole('button', { name: 'clear-覆盖模型' }));
    expect(screen.getByRole('button', { name: '覆盖模型' }).textContent).toBe('跟随项目设置');

    fireEvent.click(screen.getByRole('button', { name: 'pick-acp-覆盖模型' }));

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.save' }));
    expect(resolveForm).toHaveBeenCalledWith('rm1', {
      outcome: 'submit',
      values: {
        requiredModel: {
          agentKind: 'codex',
          providerId: 'openai',
          model: 'gpt-5.4',
          effort: 'xhigh',
          fastMode: 'ultrafast',
        },
        topics: [
          {
            id: 't1',
            what: '提交 iOS 审核',
            route: {
              agentDeviceId: 'mac-mini',
              agentKind: 'acp',
              providerId: 'acp-plugin:antigravity:agy',
              model: 'default',
              effort: 'medium',
              fastMode: false,
            },
          },
          {
            id: 't2',
            what: '发周报',
            route: {
              agentKind: 'acp',
              providerId: 'acp-plugin:unknown:engine',
              model: 'default',
              effort: '',
              fastMode: false,
            },
          },
        ],
      },
    });
  });

  it('智能路由选路在途时阻止保存旧值，解析完成或被新选择取代后再恢复保存', async () => {
    const spec: GhostFormSpec = {
      title: '选路中',
      description: null,
      fields: [
        { type: 'model', key: 'route', label: '模型', hint: null, placeholder: null, clearLabel: '跟随项目设置', allowRemote: false, required: false },
      ],
      values: { route: null },
      submitText: null,
      cancelText: null,
      action: null,
    };

    let finishFirst!: (result: ModelGroupResolveResult | null) => void;
    mocks.resolveModelGroup.mockImplementationOnce(
      () => new Promise<ModelGroupResolveResult | null>((resolve) => { finishFirst = resolve; }),
    );
    await open('r-resolving', spec);

    const saveBtn = screen.getByRole('button', { name: 'settings.ghosts.form.save' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'pick-group-模型' }));
    expect(saveBtn.disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'settings.ghosts.form.cancel' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(saveBtn);
    expect(resolveForm).not.toHaveBeenCalled();

    await act(async () => {
      finishFirst({
        outcome: 'routed',
        route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false },
      } as unknown as ModelGroupResolveResult);
    });
    expect(saveBtn.disabled).toBe(false);

    let finishSecond!: (result: ModelGroupResolveResult | null) => void;
    mocks.resolveModelGroup.mockImplementationOnce(
      () => new Promise<ModelGroupResolveResult | null>((resolve) => { finishSecond = resolve; }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'pick-group-模型' }));
    expect(saveBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '模型' }));
    expect(saveBtn.disabled).toBe(false);
    await act(async () => {
      finishSecond({
        outcome: 'routed',
        route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-7', effort: 'max', fastMode: false },
      } as unknown as ModelGroupResolveResult);
    });

    fireEvent.click(saveBtn);
    expect(resolveForm).toHaveBeenCalledWith('r-resolving', {
      outcome: 'submit',
      values: {
        route: {
          agentKind: 'codex',
          providerId: 'openai',
          model: 'gpt-5.4',
          effort: 'high',
          fastMode: false,
        },
      },
    });
  });

  it('列表内智能路由选路在途时收起或新增条目仍保留待完成结果并阻止提前保存，删除该条目则立即取消并释放保存', async () => {
    const listSpec: GhostFormSpec = {
      title: '列表选路',
      description: null,
      fields: [
        {
          type: 'list',
          key: 'topics',
          label: '要处理的事',
          hint: null,
          itemLabel: '事情',
          addText: '再加一件事',
          maxItems: 3,
          collapsed: false,
          fields: [
            { type: 'text', key: 'what', label: '什么样的消息', hint: null, placeholder: null, required: true, maxLength: 60 },
            { type: 'model', key: 'route', label: '覆盖模型', hint: null, placeholder: null, clearLabel: '跟随项目设置', allowRemote: false, required: false },
          ],
        },
      ],
      values: {
        topics: [{ id: 't1', what: '提交 iOS 审核', route: null }],
      },
      submitText: null,
      cancelText: null,
      action: null,
    };

    let finishFirst!: (result: ModelGroupResolveResult | null) => void;
    mocks.resolveModelGroup.mockImplementationOnce(
      () => new Promise<ModelGroupResolveResult | null>((resolve) => { finishFirst = resolve; }),
    );
    await open('r-list-resolving', listSpec);

    const saveBtn = screen.getByRole('button', { name: 'settings.ghosts.form.save' }) as HTMLButtonElement;
    fireEvent.click(screen.getByRole('button', { name: 'pick-group-覆盖模型' }));
    expect(saveBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '提交 iOS 审核', expanded: true }));
    expect(saveBtn.disabled).toBe(true);

    await act(async () => {
      finishFirst({
        outcome: 'routed',
        route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false },
      } as unknown as ModelGroupResolveResult);
    });
    expect(saveBtn.disabled).toBe(false);
    expect(screen.getByRole('button', { name: /提交 iOS 审核/, expanded: false }).textContent).toContain('PR跟进');

    let finishRemoved!: (result: ModelGroupResolveResult | null) => void;
    mocks.resolveModelGroup.mockImplementationOnce(
      () => new Promise<ModelGroupResolveResult | null>((resolve) => { finishRemoved = resolve; }),
    );
    fireEvent.click(screen.getByRole('button', { name: '再加一件事' }));
    fireEvent.click(screen.getByRole('button', { name: 'pick-group-覆盖模型' }));
    expect(saveBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /settings\.ghosts\.form\.removeNamed/ }));
    expect(saveBtn.disabled).toBe(false);
    await act(async () => {
      finishRemoved({
        outcome: 'routed',
        route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-4-7', effort: 'max', fastMode: false },
      } as unknown as ModelGroupResolveResult);
    });

    fireEvent.click(saveBtn);
    expect(resolveForm).toHaveBeenCalledWith('r-list-resolving', {
      outcome: 'submit',
      values: {
        topics: [
          {
            id: 't1',
            what: '提交 iOS 审核',
            route: {
              agentKind: 'codex',
              providerId: 'openai',
              model: 'gpt-5.4',
              effort: 'high',
              fastMode: false,
              modelGroup: 'pr-follow',
            },
          },
        ],
      },
    });
  });

  it('多行字段随内容长高,到上限 240px 后在框里滚动;宽度为 0(还没布局)时不量', async () => {
    const spec: GhostFormSpec = {
      ...SPEC,
      fields: [{ type: 'textarea', key: 'how', label: '要做什么', hint: null, placeholder: null, required: false, maxLength: 800 }],
      values: { how: '' },
    };
    let natural = 46;
    let width = 320;
    const proto = HTMLTextAreaElement.prototype;
    Object.defineProperty(proto, 'scrollHeight', { configurable: true, get: () => natural });
    Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => width });
    try {
      await open('r1', spec);
      const box = screen.getByLabelText('要做什么') as HTMLTextAreaElement;
      expect(box.style.height).toBe('48px');
      expect(box.style.overflowY).toBe('hidden');

      natural = 150;
      fireEvent.change(box, { target: { value: '第一行\n第二行\n第三行\n第四行\n第五行\n第六行' } });
      expect(box.style.height).toBe('152px');

      natural = 600;
      fireEvent.change(box, { target: { value: '很长的说明'.repeat(80) } });
      expect(box.style.height).toBe('240px');
      expect(box.style.overflowY).toBe('auto');

      width = 0;
      natural = 0;
      fireEvent.change(box, { target: { value: '还没布局出来' } });
      expect(box.style.height).toBe('240px');
    } finally {
      delete (proto as { scrollHeight?: number }).scrollHeight;
      delete (proto as { clientWidth?: number }).clientWidth;
    }
  });

  it('弹窗宽度变化时重新量高;用户拖大后再输入保留拖出来的高度并可滚动;表单关掉后断开尺寸监听', async () => {
    const observers: FakeResizeObserver[] = [];
    class FakeResizeObserver {
      readonly disconnect = vi.fn();
      constructor(readonly callback: () => void) { observers.push(this); }
      observe() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const latest = () => observers[observers.length - 1]!;
    const spec: GhostFormSpec = {
      ...SPEC,
      fields: [{ type: 'textarea', key: 'how', label: '要做什么', hint: null, placeholder: null, required: false, maxLength: 800 }],
      values: { how: '先看看是哪个项目的审核' },
      action: null,
    };
    let natural = 46;
    let width = 320;
    const proto = HTMLTextAreaElement.prototype;
    Object.defineProperty(proto, 'scrollHeight', { configurable: true, get: () => natural });
    Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => width });
    try {
      await open('r1', spec);
      const box = screen.getByLabelText('要做什么') as HTMLTextAreaElement;
      expect(box.style.height).toBe('48px');

      natural = 100;
      latest().callback();
      expect(box.style.height).toBe('48px');
      width = 200;
      latest().callback();
      expect(box.style.height).toBe('102px');

      box.style.height = '400px';
      latest().callback();
      expect(box.style.overflowY).toBe('auto');
      natural = 600;
      fireEvent.change(box, { target: { value: '拖大后接着写'.repeat(60) } });
      expect(box.style.height).toBe('400px');
      expect(box.style.overflowY).toBe('auto');

      fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.cancel' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(observers.length).toBeGreaterThan(1);
      expect(observers.every((observer) => observer.disconnect.mock.calls.length > 0)).toBe(true);
    } finally {
      delete (proto as { scrollHeight?: number }).scrollHeight;
      delete (proto as { clientWidth?: number }).clientWidth;
      vi.unstubAllGlobals();
    }
  });
});
