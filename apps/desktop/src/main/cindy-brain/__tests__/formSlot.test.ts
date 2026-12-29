import { afterEach, describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost';
import { ghostFormMissingRequired, type GhostFormAnswer } from '../../../shared/ghostForm';
import type { PluginModelPickerRoute } from '../../../shared/pluginModelPicker';
import { GhostFormSlot, type FormSlotDeps, type GhostFormShowParams } from '../formSlot';
import { GhostFormDialogBridge, type GhostFormDelivery, type GhostFormPush } from '../ghostFormDialogBridge';
import { PluginLifecycleInvalidated } from '../pluginRetirement.js';

function formGhost(options: { form?: boolean; enabled?: boolean } = {}): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 3,
      id: 'form-ghost',
      name: '表单插件',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      ...(options.form === false ? {} : { form: true }),
    },
    dir: '/fake/form-ghost',
    enabled: options.enabled ?? true,
  } as InstalledGhost;
}

const FORM = {
  title: '顾雍\u0007',
  description: '消息先对上是哪件事再交出去。',
  fields: [
    { type: 'switch', key: 'enabled', label: '关注中' },
    { type: 'choice', key: 'scope', label: '看哪些消息', options: [{ value: 'mention', label: '只看 @我的' }, { value: 'all', label: '全部消息' }] },
    {
      type: 'list', key: 'topics', label: '要处理的事', itemLabel: '事情', maxItems: 2,
      fields: [
        { type: 'text', key: 'what', label: '什么样的消息', required: true, maxLength: 10 },
        { type: 'select', key: 'project', label: '交给哪个项目', required: true, options: [{ value: 'chat', label: '对话' }, { value: '/work/a', label: 'A' }] },
      ],
    },
  ],
  values: {
    enabled: true,
    scope: 'nope',
    topics: [
      { id: 't1', what: '提交 iOS 审核', project: 'chat', stray: 'x' },
      { id: 'bad id!', what: '一二三四五六七八九十十一', project: '/gone' },
      { what: '第三条超出上限', project: 'chat' },
    ],
  },
  action: { id: 'unfollow', text: '删除关注', danger: true, confirm: '确定删除关注?', icon: 'trash' },
};

function makeSlot(overrides: Partial<FormSlotDeps> = {}, answer: GhostFormAnswer = { outcome: 'cancel' }) {
  let clock = 0;
  const showForm = vi.fn(async (_params: GhostFormShowParams) => answer);
  const deps: FormSlotDeps = {
    getGhost: () => formGhost(),
    hasFocusedWindow: () => true,
    now: () => (clock += 60_000),
    showForm,
    ...overrides,
  };
  return { slot: new GhostFormSlot(deps), showForm };
}

describe('formSlot · 资格审与载荷校验', () => {
  it.each([
    ['未声明 form', formGhost({ form: false })],
    ['插件已停用', formGhost({ enabled: false })],
    ['插件不存在', null],
  ])('%s → PERMISSION_DENIED,不弹窗', async (_name, ghost) => {
    const { slot, showForm } = makeSlot({ getGhost: () => ghost });
    expect(await slot.handleRequest('form-ghost', FORM)).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(showForm).not.toHaveBeenCalled();
  });

  it('手机插件页来的请求回 UNAVAILABLE(暂不支持),不在桌面弹', async () => {
    const { slot, showForm } = makeSlot();
    expect(await slot.handleRequest('form-ghost', { ...FORM, mobilePageId: '00000000-0000-0000-0000-000000000000' }))
      .toMatchObject({ ok: false, errorCode: 'UNAVAILABLE' });
    expect(showForm).not.toHaveBeenCalled();
  });

  it.each([
    ['缺标题', { ...FORM, title: '  ' }],
    ['标题过长', { ...FORM, title: '长'.repeat(41) }],
    ['没有字段', { ...FORM, fields: [] }],
    ['字段 key 为 id(留给列表条目)', { ...FORM, fields: [{ type: 'text', key: 'id', label: 'x' }] }],
    ['字段 key 重复', { ...FORM, fields: [{ type: 'switch', key: 'a', label: 'x' }, { type: 'switch', key: 'a', label: 'y' }] }],
    ['未知字段类型', { ...FORM, fields: [{ type: 'date', key: 'a', label: 'x' }] }],
    ['下拉没有选项', { ...FORM, fields: [{ type: 'select', key: 'a', label: 'x', options: [] }] }],
    ['分段选项超过 5 个', { ...FORM, fields: [{ type: 'choice', key: 'a', label: 'x', options: 'abcdef'.split('').map((v) => ({ value: v, label: v })) }] }],
    ['列表里再套列表', { ...FORM, fields: [{ type: 'list', key: 'a', label: 'x', itemLabel: 'y', maxItems: 2, fields: [{ type: 'list', key: 'b', label: 'z', itemLabel: 'w', maxItems: 1, fields: [] }] }] }],
    ['maxItems 超上限', { ...FORM, fields: [{ ...FORM.fields[2], maxItems: 21 }] }],
    ['list.collapsed 不是布尔值', { ...FORM, fields: [{ ...FORM.fields[2], collapsed: 'yes' }] }],
    ['额外操作 id 非法', { ...FORM, action: { id: 'un follow', text: '删除关注' } }],
    ['额外操作图标不在主机图标集里', { ...FORM, action: { id: 'unfollow', text: '删除关注', icon: 'skull' } }],
    ['model.allowRemote 不是布尔值', { ...FORM, fields: [{ type: 'model', key: 'route', label: '模型', allowRemote: 'yes' }] }],
    ['model.clearLabel 超长', { ...FORM, fields: [{ type: 'model', key: 'route', label: '模型', clearLabel: '长'.repeat(81) }] }],
  ])('%s → INVALID_REQUEST,不弹窗', async (_name, payload) => {
    const { slot, showForm } = makeSlot();
    expect(await slot.handleRequest('form-ghost', payload)).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
    expect(showForm).not.toHaveBeenCalled();
  });

  it('交给窗口的表单:身份来自已装清单,文案已净化,初始值按字段收口', async () => {
    const { slot, showForm } = makeSlot();
    await slot.handleRequest('form-ghost', FORM);
    const shown = showForm.mock.calls[0]![0];
    expect(shown).toMatchObject({ ghostId: 'form-ghost', ghostName: '表单插件' });
    expect(shown.spec.title).toBe('顾雍');
    expect(shown.spec.action).toEqual({ id: 'unfollow', text: '删除关注', danger: true, confirm: '确定删除关注?', icon: 'trash' });
    expect(shown.spec.values).toEqual({
      enabled: true,
      scope: 'mention',
      topics: [
        { id: 't1', what: '提交 iOS 审核', project: 'chat' },
        { what: '一二三四五六七八九十', project: '' },
      ],
    });
    expect(shown.spec.fields[2]).toMatchObject({ type: 'list', collapsed: false });
    await slot.handleRequest('form-ghost', { ...FORM, fields: [FORM.fields[0], FORM.fields[1], { ...FORM.fields[2], collapsed: true }] });
    expect(showForm.mock.calls[1]![0].spec.fields[2]).toMatchObject({ type: 'list', collapsed: true });
  });
});

describe('formSlot · 打扰钳制与前台', () => {
  it('上个表单关掉 1 秒内再请求 → RATE_LIMITED(从关掉时算起);已有表单在场 → BUSY;Cindy 不在前台 → UNAVAILABLE', async () => {
    let now = 0;
    const { slot } = makeSlot({ now: () => now, showForm: async () => { now += 5000; return { outcome: 'cancel' }; } });
    expect((await slot.handleRequest('form-ghost', FORM)).ok).toBe(true);
    now += 500;
    expect(await slot.handleRequest('form-ghost', FORM)).toMatchObject({ ok: false, errorCode: 'RATE_LIMITED' });
    now += 1000;
    expect((await slot.handleRequest('form-ghost', FORM)).ok).toBe(true);

    let release!: (answer: GhostFormAnswer) => void;
    const pending = makeSlot({ showForm: () => new Promise((resolve) => { release = resolve; }) });
    const first = pending.slot.handleRequest('form-ghost', FORM);
    expect(await pending.slot.handleRequest('other-ghost', FORM)).toMatchObject({ ok: false, errorCode: 'BUSY' });
    release({ outcome: 'cancel' });
    await first;

    const away = makeSlot({ hasFocusedWindow: () => false });
    expect(await away.slot.handleRequest('form-ghost', FORM)).toMatchObject({ ok: false, errorCode: 'UNAVAILABLE' });
    expect(away.showForm).not.toHaveBeenCalled();
  });

  it('投不出去(窗口通道不可用)→ UNAVAILABLE,而不是「用户取消」', async () => {
    const { slot } = makeSlot({ showForm: async () => { throw new Error('no window'); } });
    expect(await slot.handleRequest('form-ghost', FORM)).toMatchObject({ ok: false, errorCode: 'UNAVAILABLE' });
  });
});

describe('formSlot · 答复收口', () => {
  it.each<[string, GhostFormAnswer, unknown]>([
    [
      '保存:回包按原表单收口(多余 key、越界条目、无效下拉值都不交给插件)',
      { outcome: 'submit', values: { enabled: 'yes', scope: 'all', extra: 1, topics: [
        { id: 't1', what: '改过的', project: '/work/a' },
        { what: '新的', project: '/elsewhere' },
        { what: '第三条', project: 'chat' },
      ] } },
      { ok: true, outcome: 'submit', values: { enabled: false, scope: 'all', topics: [
        { id: 't1', what: '改过的', project: '/work/a' },
        { what: '新的', project: '' },
      ] } },
    ],
    ['额外操作:回插件声明的操作 id', { outcome: 'action' }, { ok: true, outcome: 'action', action: 'unfollow' }],
    ['取消', { outcome: 'cancel' }, { ok: true, outcome: 'cancel' }],
  ])('%s', async (_name, answer, expected) => {
    const { slot } = makeSlot({}, answer);
    expect(await slot.handleRequest('form-ghost', FORM)).toEqual(expected);
  });

  it('表单没有额外操作时,回包里的 action 按取消处理', async () => {
    const { slot } = makeSlot({}, { outcome: 'action' });
    expect(await slot.handleRequest('form-ghost', { ...FORM, action: undefined })).toEqual({ ok: true, outcome: 'cancel' });
  });

  it('model 字段按 allowRemote 与路由形状收口初始值和回包,必填校验拦截 null 与越权远程路由', async () => {
    const localRoute: PluginModelPickerRoute = {
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-5.4',
      effort: 'high',
      fastMode: false,
    };
    const remoteRoute: PluginModelPickerRoute = {
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-4-7',
      effort: 'max',
      fastMode: true,
      agentDeviceId: 'mac-mini',
    };
    const acpRoute: PluginModelPickerRoute = {
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      model: 'default',
      effort: 'medium',
      fastMode: false,
      agentDeviceId: 'mac-mini',
    };
    const formWithModels = {
      title: '模型覆盖',
      fields: [
        { type: 'model', key: 'localOnly', label: '本机模型', clearLabel: '跟随默认\u0007', required: true },
        { type: 'model', key: 'remoteOk', label: '任意位置模型', placeholder: '跟随项目设置', allowRemote: true },
        {
          type: 'list',
          key: 'topics',
          label: '要处理的事',
          itemLabel: '事情',
          maxItems: 3,
          fields: [
            { type: 'text', key: 'what', label: '什么样的消息', required: true },
            { type: 'model', key: 'route', label: '模型', clearLabel: '跟随项目设置', allowRemote: true },
          ],
        },
      ],
      values: {
        localOnly: remoteRoute,
        remoteOk: remoteRoute,
        topics: [
          { id: 't1', what: '发版', route: acpRoute },
          { id: 't2', what: '答疑', route: { ...remoteRoute, stray: 'nope' } },
          { id: 't3', what: '巡检', route: { agentKind: 'acp', providerId: 'openai', model: 'x', effort: '', fastMode: false } },
        ],
      },
    };

    const { slot, showForm } = makeSlot(
      {},
      {
        outcome: 'submit',
        values: {
          localOnly: remoteRoute,
          remoteOk: { ...localRoute, modelGroup: 'pr-follow' },
          topics: [
            { id: 't1', what: '发版', route: remoteRoute },
            { id: 't2', what: '答疑', route: null },
          ],
        },
      },
    );

    const res = await slot.handleRequest('form-ghost', formWithModels);
    const shown = showForm.mock.calls[0]![0];
    expect(shown.spec.fields[0]).toMatchObject({
      type: 'model',
      clearLabel: '跟随默认',
      allowRemote: false,
      required: true,
    });
    expect(shown.spec.values).toEqual({
      localOnly: null,
      remoteOk: remoteRoute,
      topics: [
        { id: 't1', what: '发版', route: acpRoute },
        { id: 't2', what: '答疑', route: null },
        { id: 't3', what: '巡检', route: null },
      ],
    });
    expect(res).toEqual({
      ok: true,
      outcome: 'submit',
      values: {
        localOnly: null,
        remoteOk: { ...localRoute, modelGroup: 'pr-follow' },
        topics: [
          { id: 't1', what: '发版', route: remoteRoute },
          { id: 't2', what: '答疑', route: null },
        ],
      },
    });

    expect(ghostFormMissingRequired(shown.spec.fields, { localOnly: null, remoteOk: null, topics: [] })).toEqual(['localOnly']);
    expect(ghostFormMissingRequired(shown.spec.fields, { localOnly: remoteRoute, remoteOk: null, topics: [] })).toEqual(['localOnly']);
    expect(ghostFormMissingRequired(shown.spec.fields, { localOnly: localRoute, remoteOk: null, topics: [] })).toEqual([]);
  });
});

describe('ghostFormDialogBridge · 往返与收尾', () => {
  afterEach(() => vi.useRealTimers());

  function makeBridge(timeoutMs = 1000) {
    const delivered: GhostFormPush[] = [];
    const dismissed: string[] = [];
    let closeWindow: () => void = () => {};
    const delivery: GhostFormDelivery = {
      windowId: 7,
      dismiss: (requestId) => dismissed.push(requestId),
      onClosed: (callback) => { closeWindow = callback; return () => { closeWindow = () => {}; }; },
    };
    const bridge = new GhostFormDialogBridge({
      deliver: (payload) => { delivered.push(payload); return delivery; },
      timeoutMs,
    });
    const ask = () => bridge.request({ ghostId: 'form-ghost', ghostName: '表单插件', spec: { title: 't', description: null, fields: [], values: {}, submitText: null, cancelText: null, action: null } });
    return { bridge, delivered, dismissed, ask, closeWindow: () => closeWindow() };
  }

  it('只认投递目标窗口的回包;形状非法的回包按取消结算', async () => {
    const { bridge, delivered, ask } = makeBridge();
    const answer = ask();
    const { requestId } = delivered[0];
    expect(bridge.resolve(8, requestId, { outcome: 'submit', values: {} })).toBe(false);
    expect(bridge.resolve(7, requestId, { outcome: 'approve' })).toBe(true);
    expect(await answer).toEqual({ outcome: 'cancel' });
    expect(bridge.resolve(7, requestId, { outcome: 'submit' })).toBe(false);
  });

  it('超时按取消结算并收起窗口里的表单;窗口关闭立即按取消结算', async () => {
    vi.useFakeTimers();
    const timed = makeBridge(1000);
    const answer = timed.ask();
    vi.advanceTimersByTime(1000);
    expect(await answer).toEqual({ outcome: 'cancel' });
    expect(timed.dismissed).toEqual([timed.delivered[0].requestId]);

    const closed = makeBridge(1000);
    const second = closed.ask();
    closed.closeWindow();
    expect(await second).toEqual({ outcome: 'cancel' });
    expect(closed.dismissed).toEqual([]);
    expect(closed.bridge.pendingCount).toBe(0);
  });

  it('cancelAll 按取消结算并收起;投不出去时 reject(由槽回 UNAVAILABLE)', async () => {
    const { bridge, dismissed, delivered, ask } = makeBridge();
    const answer = ask();
    bridge.cancelAll('form-ghost');
    expect(await answer).toEqual({ outcome: 'cancel' });
    expect(dismissed).toEqual([delivered[0].requestId]);

    const nowhere = new GhostFormDialogBridge({ deliver: () => null });
    await expect(nowhere.request({ ghostId: 'g', ghostName: 'g', spec: { title: 't', description: null, fields: [], values: {}, submitText: null, cancelText: null, action: null } }))
      .rejects.toThrow();
  });

  it('aborts open form dialog with dismiss and skips delivery when signal is already aborted', async () => {
    const dismissed: string[] = [];
    const deliver = vi.fn((_payload: GhostFormPush) => ({
      windowId: 7,
      dismiss: (id: string) => dismissed.push(id),
      onClosed: () => () => {},
    }));
    const bridge = new GhostFormDialogBridge({ deliver, timeoutMs: 60_000 });
    const spec = { title: 't', description: null, fields: [], values: {}, submitText: null, cancelText: null, action: null };

    const preAborted = new AbortController();
    preAborted.abort();
    expect(await bridge.request({ ghostId: 'g', ghostName: 'g', spec }, preAborted.signal))
      .toEqual({ outcome: 'cancel' });
    expect(deliver).not.toHaveBeenCalled();

    const controller = new AbortController();
    const pending = bridge.request({ ghostId: 'g', ghostName: 'g', spec }, controller.signal);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ ghostId: 'g' }));
    const requestId = deliver.mock.calls[0]![0].requestId;
    controller.abort();
    expect(await pending).toEqual({ outcome: 'cancel' });
    expect(dismissed).toEqual([requestId]);
    expect(bridge.resolve(7, requestId, { outcome: 'submit', values: {} })).toBe(false);
    expect(bridge.pendingCount).toBe(0);
  });
});

describe('formSlot · requestHostForm', () => {
  const HOST_SPEC = { title: '选择账号', description: null, fields: [], values: {}, submitText: 'Run', cancelText: null, action: null };

  it('supports enabled plugins without form manifest permission, requires focused window, forwards iconDataUrl, and blocks remote calls', async () => {
    const showForm = vi.fn<FormSlotDeps['showForm']>(async () => ({ outcome: 'submit', values: { account: 'a' } }));
    const unfocusedSlot = makeSlot({
      getGhost: () => formGhost({ form: false }),
      hasFocusedWindow: () => false,
      showForm,
    });
    expect(await unfocusedSlot.slot.requestHostForm('form-ghost', HOST_SPEC, { callId: 'u1' }))
      .toMatchObject({ ok: false, errorCode: 'UNAVAILABLE', reason: 'unfocused' });
    expect(showForm).not.toHaveBeenCalled();

    const { slot } = makeSlot({
      getGhost: () => ({ ...formGhost({ form: false }), iconDataUrl: 'data:image/png;base64,BBB' } as InstalledGhost),
      hasFocusedWindow: () => true,
      showForm,
    });

    const controller = new AbortController();
    const ok = await slot.requestHostForm('form-ghost', HOST_SPEC, { callId: 'c1', signal: controller.signal });
    expect(ok).toEqual({ ok: true, value: { outcome: 'submit', values: { account: 'a' } } });
    expect(showForm).toHaveBeenCalledWith(
      expect.objectContaining({ iconDataUrl: 'data:image/png;base64,BBB' }),
      controller.signal,
    );

    const remoteSlot = makeSlot({
      getGhost: () => formGhost({ form: false }),
      isRemoteCallActive: () => true,
      showForm,
    });
    expect(await remoteSlot.slot.requestHostForm('form-ghost', HOST_SPEC, { callId: 'r1' }))
      .toMatchObject({ ok: false, errorCode: 'UNAVAILABLE', reason: 'remote' });
    expect(showForm).toHaveBeenCalledTimes(1);
  });

  it('shares dialogInFlight mutex with handleRequest and returns CANCELLED when signal aborts', async () => {
    let release!: (value: GhostFormAnswer) => void;
    const showForm = vi.fn<FormSlotDeps['showForm']>(() => new Promise<GhostFormAnswer>((resolve) => { release = resolve; }));
    const { slot } = makeSlot({ showForm });
    const controller = new AbortController();
    const first = slot.requestHostForm('form-ghost', HOST_SPEC, { signal: controller.signal });

    expect(await slot.handleRequest('form-ghost', FORM)).toMatchObject({ ok: false, errorCode: 'BUSY' });
    expect(await slot.requestHostForm('other', HOST_SPEC)).toMatchObject({ ok: false, errorCode: 'BUSY' });

    controller.abort();
    release({ outcome: 'cancel' });
    expect(await first).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
  });

  it('maps thrown lifecycle invalidation and missing windows without leaking busy lock', async () => {
    const showForm = vi.fn<FormSlotDeps['showForm']>(async () => { throw new Error('no window'); });
    const { slot } = makeSlot({ showForm });
    expect(await slot.requestHostForm('form-ghost', HOST_SPEC))
      .toMatchObject({ ok: false, errorCode: 'UNAVAILABLE', reason: 'window_unavailable' });

    showForm.mockRejectedValueOnce(new PluginLifecycleInvalidated());
    expect(await slot.requestHostForm('form-ghost', HOST_SPEC))
      .toMatchObject({ ok: false, errorCode: 'LIFECYCLE_INVALIDATED' });

    showForm.mockResolvedValueOnce({ outcome: 'cancel' });
    expect(await slot.requestHostForm('form-ghost', HOST_SPEC))
      .toEqual({ ok: true, value: { outcome: 'cancel' } });
  });
});
