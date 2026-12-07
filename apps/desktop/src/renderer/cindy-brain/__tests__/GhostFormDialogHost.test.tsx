// @vitest-environment jsdom
/**
 * GhostFormDialogHost.test — form 槽 renderer 落地的组件测试。
 *
 * 测试价值
 * - 生产入口与可观察结果:挂载 GhostFormDialogHost,经 electronAPI.ghosts.onFormRequest 推入表单;
 *   用户看到的报错、点保存/取消/额外操作后回给 main 的答复(resolveForm 的参数)。
 * - Bug／规则依据:新增 form 槽(2026-11-23);列表新增 collapsed(2026-12-04,飞书 Pro 只有一件事时也要先看到列表,
 *   原来一条就直接展开);DESIGN.md §4 Inputs & Forms(必填项就地报错、聚焦第一个错项)
 *   与 §4 Dialog & Modal(取消 / 额外操作 / 主操作的顺序与语义,不点遮罩关闭)。
 * - 现有覆盖缺口:新组件;main 侧单测只覆盖收口与往返,不覆盖用户在表单里增删条目、必填拦截和
 *   额外操作的二次确认。
 * - 最小失败输入:列表设了 collapsed 且只有一条时仍直接展开;列表加满(没有「添加」按钮)且条目都收起时打开后焦点落空;必填项为空时点保存;二次确认开着时表单被撤销、随后新表单弹出、旧确认被点了确认;新增一条(上一条收起成摘要)后不填就保存,应展开它并提示;
 *   保存后条目 id 不该凭空出现,已有条目 id 要带回;model 字段选模/调强度/清回跟随默认/选智能路由失败提示/必填拦下/收起摘要展示与不暴露 acp-plugin: 内部标识;
 *   二次确认点了取消;main 发来 dismissed;多行字段内容变多后高度不跟着长、超过上限仍在长、还没布局(宽 0)时被量成 0、
 *   弹窗变窄后高度不变、用户拖大后一输入又被压回上限、表单关掉后还在监听尺寸。
 * - tier:unit(jsdom,只在测试内渲染组件,无真实 IPC)。单独成文件:需要 jsdom 环境,不能并入 node 环境的
 *   formSlot.test.ts;组件此前没有测试文件。
 * - 实测耗时:见 PR 描述。
 */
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

  const open = (requestId = 'r1', spec: GhostFormSpec = SPEC) => {
    render(<GhostFormDialogHost />);
    act(() => push!({ requestId, ghostId: 'xd-feishu', ghostName: 'XD Feishu', spec }));
  };

  it('必填项为空时保存被拦下并就地报错;新增一条时上一条收起成摘要,没填的新条目在保存时展开提示;回包带回已有条目 id', () => {
    open();
    expect(screen.getByText('XD Feishu')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.save' }));
    expect(resolveForm).not.toHaveBeenCalled();
    expect(screen.getByText('settings.ghosts.form.required')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('什么样的消息'), { target: { value: '让我提交 iOS 审核' } });
    fireEvent.click(screen.getByRole('button', { name: '再加一件事' }));
    // 同时只展开一条:第一条收成以内容为标题的摘要行,只剩新条目的输入框。
    expect(screen.getByRole('button', { name: /让我提交 iOS 审核/ }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getAllByLabelText('什么样的消息')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /让我提交 iOS 审核/ }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.save' }));
    expect(resolveForm).not.toHaveBeenCalled();
    // 保存时展开没填完的那条并就地提示,刚才展开的那条收起。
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

  it('列表要求先收起(collapsed)时,只有一条也先显示摘要行,点开才编辑;已加满没有「添加」时焦点落在摘要行;保存照常带回条目 id', () => {
    const list = SPEC.fields[0] as Extract<GhostFormSpec['fields'][number], { type: 'list' }>;
    open('r1', { ...SPEC, fields: [{ ...list, collapsed: true, maxItems: 1 }], values: { topics: [{ id: 't1', what: '推进 Cindy 的 PR' }] } });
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
    open();
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '删除关注' })); });
    // 二次确认绑定表单生命周期的取消信号(表单被撤销时一起取消)。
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
    open('r2');
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.cancel' }));
    expect(resolveForm).toHaveBeenCalledWith('r2', { outcome: 'cancel' });
  });

  it('main 发来 dismissed(那边已超时结算)时直接收起并取消还开着的二次确认;旧确认迟到的点击不回包、不关掉新表单', async () => {
    // 依据:自动审阅指出的竞态——二次确认由全局 ConfirmDialogProvider 持有,表单被撤销后它若还在,
    // 用户再点确认会走旧回调,把之后弹出的新表单一起关掉、新请求拿不到答复。
    open();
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

    open('rm1', modelSpec);

    // allowRemote=false → sshRemote=true; 未填必填 model 时保存被拦下
    expect(screen.getByTestId('model-field-必填模型').getAttribute('data-purpose')).toBe('one-shot');
    expect(screen.getByTestId('model-field-必填模型').getAttribute('data-ssh-remote')).toBe('true');
    // 列表收起摘要:未选模型不占位;未知插件引擎的 default 模型回落本地化通用名,不暴露 acp-plugin: 内部标识
    expect(screen.getByRole('button', { name: /发周报/ }).textContent).toContain('newChat.pluginEngines.genericName');
    expect(screen.getByRole('button', { name: /发周报/ }).textContent).not.toContain('acp-plugin:');

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.form.save' }));
    expect(resolveForm).not.toHaveBeenCalled();
    expect(screen.getByText('settings.ghosts.form.required')).toBeTruthy();

    // 选定顶层必填模型并调推理强度和速度
    fireEvent.click(screen.getByRole('button', { name: '必填模型' }));
    fireEvent.click(screen.getByRole('button', { name: 'set-effort-必填模型' }));
    fireEvent.click(screen.getByRole('button', { name: 'set-fast-必填模型' }));

    // 展开第一条,先测智能路由解析失败提示,再选成功路由,最后切回跟随项目设置,再改选插件引擎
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

    // 收起后再看摘要:展示智能路由名称
    fireEvent.click(screen.getByRole('button', { name: '提交 iOS 审核', expanded: true }));
    expect(screen.getByRole('button', { name: /提交 iOS 审核/, expanded: false }).textContent).toContain('PR跟进');

    // 重新展开并清回「跟随项目设置」→ null
    fireEvent.click(screen.getByRole('button', { name: /提交 iOS 审核/, expanded: false }));
    fireEvent.click(screen.getByRole('button', { name: 'clear-覆盖模型' }));
    expect(screen.getByRole('button', { name: '覆盖模型' }).textContent).toBe('跟随项目设置');

    // 再点选插件引擎(allowRemote=true 保留 deviceId)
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
    open('r-resolving', spec);

    const saveBtn = screen.getByRole('button', { name: 'settings.ghosts.form.save' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);

    // 启动慢选路：保存按钮立即禁用，点保存不能提前提交旧值 null；取消按钮仍可用
    fireEvent.click(screen.getByRole('button', { name: 'pick-group-模型' }));
    expect(saveBtn.disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'settings.ghosts.form.cancel' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(saveBtn);
    expect(resolveForm).not.toHaveBeenCalled();

    // 选路完成后恢复保存，并提交解析出的新路由
    await act(async () => {
      finishFirst({
        outcome: 'routed',
        route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false },
      } as unknown as ModelGroupResolveResult);
    });
    expect(saveBtn.disabled).toBe(false);

    // 再起一次慢选路，中途改点普通模型：应立即释放等待、不被旧请求卡住保存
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
    open('r-list-resolving', listSpec);

    const saveBtn = screen.getByRole('button', { name: 'settings.ghosts.form.save' }) as HTMLButtonElement;
    // 在第一条启动慢选路后，立即收起该条目（卸载 GhostFormModelFieldControl）
    fireEvent.click(screen.getByRole('button', { name: 'pick-group-覆盖模型' }));
    expect(saveBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '提交 iOS 审核', expanded: true }));
    expect(saveBtn.disabled).toBe(true);

    // 选路完成后，已收起的条目摘要立即显示新路由，保存恢复
    await act(async () => {
      finishFirst({
        outcome: 'routed',
        route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false },
      } as unknown as ModelGroupResolveResult);
    });
    expect(saveBtn.disabled).toBe(false);
    expect(screen.getByRole('button', { name: /提交 iOS 审核/, expanded: false }).textContent).toContain('PR跟进');

    // 新增第二条并启动慢选路，随后直接删除第二条：应立即释放保存，迟到的解析不覆盖第一条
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

  it('多行字段随内容长高,到上限 240px 后在框里滚动;宽度为 0(还没布局)时不量', () => {
    // 依据:插件作者反馈表单多行框固定 2 行写不下(飞书 Pro 的「什么事」「要做什么」常写好几句),
    // 要随内容长高、又不能把弹窗撑爆。jsdom 不排版,scrollHeight / clientWidth 按要验证的情形给定。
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
      open('r1', spec);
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

  it('弹窗宽度变化时重新量高;用户拖大后再输入保留拖出来的高度并可滚动;表单关掉后断开尺寸监听', () => {
    // 依据:自动审阅指出只在输入时量高的话,宽度变化(换行数随之变)那条路径没人保护;拖大后一输入又被压回上限。
    // jsdom 没有 ResizeObserver,换成能手动触发回调的替身;浏览器把拖出来的高度写进内联样式,这里直接改 style.height。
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
      open('r1', spec);
      const box = screen.getByLabelText('要做什么') as HTMLTextAreaElement;
      expect(box.style.height).toBe('48px');

      // 宽度没变的尺寸回调(比如自己刚设了高度)不重新量。
      natural = 100;
      latest().callback();
      expect(box.style.height).toBe('48px');
      // 弹窗变窄,同样的字折成更多行。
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
