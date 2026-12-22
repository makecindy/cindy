import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { CINDY_TEST_LOCAL } from '../../../shared/cindyTest.js';
import { cindyTestWindowApi } from '../../../preload/cindyTest.js';
import { encodeCatalogModelPin } from '../../../shared/catalogModelPin.js';
import { registerCindyTest, callCindyTest } from '../index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ports = vi.hoisted(() => ({
  handle: vi.fn(), invalidate: vi.fn(), openPath: vi.fn(), trust: vi.fn(),
  local: vi.fn(), decide: vi.fn(), remote: vi.fn(), driver: vi.fn(), vision: vi.fn(), lifetime: 1, root: '',
  share: vi.fn(), catalog: vi.fn(), sampler: vi.fn(),
}));
vi.mock('electron', () => ({ app: {}, ipcMain: { handle: ports.handle }, shell: { openPath: ports.openPath } }));
vi.mock('../../lifecycle.js', () => ({ onQuit: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../appSessionState.js', () => ({
  getDataOwnerLifetime: () => ports.lifetime,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (...parts: string[]) => join(ports.root, 'account-' + ports.lifetime, ...parts),
  onAppSessionInvalidated: ports.invalidate,
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: ports.trust }));
vi.mock('../model.js', () => ({ invokeModel: ports.local }));
vi.mock('../vision.js', () => ({ createSharedVisionRun: ports.vision }));
vi.mock('../../device-link/providerShareGuest.js', () => ({ findReceivedShare: ports.share }));
vi.mock('../../remote-agent/controller/deviceCatalog.desktop.js', () => ({ readRemoteVisibleProviders: ports.catalog }));
vi.mock('../../mcp-integrations/computer.desktop.js', () => ({ openCindyTestDriver: ports.driver }));
vi.mock('../windowFrames.js', () => ({ createWindowSampler: ports.sampler }));
vi.mock('../remote.js', () => ({ invokeRemote: ports.remote, invokeDecision: ports.decide }));
vi.mock('../../cindy-evaluate/decisionPickerModels.js', () => ({
  listDecisionPickerLocalModels: () => [{ source: 'cindy' }, { source: 'own' }],
  listDecisionPickerRemoteModels: async () => [{ source: 'remote' }],
}));

type Runtime = Awaited<ReturnType<NonNullable<Parameters<typeof registerCindyTest>[0]>>>;
const run = vi.fn<Runtime['testTarget']>();
const id = 'fda6379b-873f-4cd2-a549-a5b62c695ca8';
const data = { ok: true, reason: '', steps: [], durationMs: 15, p95Ms: 5, report: '/reports/' + id + '/index.html' };
const basic = { target: 'game', count: 2 };
const execution = { agentKind: 'pi', providerId: 'vision', model: 'watch' };
const decision = { agentKind: 'codex', providerId: 'strategy', model: 'plan' } as const;
const custom = { target: 'window', count: 3, id: 'test', goal: 'check', decision, execution };
let sender: EventEmitter;
function request(action: string, payload?: unknown) {
  const [channel, handler] = ports.handle.mock.calls[0];
  expect(channel).toBe(CINDY_TEST_LOCAL);
  return handler({ sender }, action, payload) as Promise<unknown>;
}
beforeEach(() => {
  vi.resetAllMocks();
  ports.lifetime = 1;
  sender = new EventEmitter();
  run.mockResolvedValue(data);
  registerCindyTest(async () => ({ testTarget: run, listTargets: async () => [] }));
});

it('shares saved cases with chat, resolves defaults when running and isolates owners', async () => {
  ports.root = mkdtempSync(join(tmpdir(), 'cindy-library-'));
  try {
    const input = { ...basic, goal: '打开面板' };
    const draft = { op: 'save', folder: '游戏/菜单', name: '面板', input };
    const saved = await callCindyTest(draft) as { cases: Array<{id: string}> };
    const key = saved.cases[0].id;
    await expect(request('library')).resolves.toEqual(saved);
    await expect(callCindyTest({op:'runCase',id:key})).rejects.toThrow('MODELS_REQUIRED');
    await request('defaults',{decision,execution});
    await callCindyTest({...draft,id:key,name:'重命名'});
    await expect(callCindyTest({op:'runCase',id:key})).resolves.toMatchObject({ok:true});
    expect(run.mock.lastCall?.[0]).toMatchObject({ ...input, execution });
    expect(run.mock.lastCall?.[0]).not.toHaveProperty('decision');
    await expect(request('library')).resolves.toMatchObject({ defaults: { decision, execution } });
    await expect(callCindyTest({op:'defaults'})).rejects.toThrow();
    ports.lifetime++;
    await expect(request('library')).resolves.toEqual({defaults:{},cases:[]});
    ports.lifetime--;
    await callCindyTest({...draft,id:key,input:{target:'window',windowTitle:'心动小镇',goal:'打开手表',count:1}});
    await expect(request('runCase',{id:key})).rejects.toThrow('WINDOW_NOT_FOUND');
    expect(run).toHaveBeenCalledTimes(1);
    await request('delete',{id:key});
    await expect(callCindyTest({op:'library'})).resolves.toMatchObject({cases:[]});
  } finally {
    rmSync(ports.root,{recursive:true,force:true});
    ports.root='';
  }
});

it('reads labeled cases saved by an older client as editable rules', async () => {
  ports.root = mkdtempSync(join(tmpdir(), 'cindy-labeled-'));
  try {
    const input = { ...basic, goal: '目标：关闭公告\n操作条件：右上角叉号可见\n停止条件：被遮挡\n通过条件：公告消失' };
    await callCindyTest({ op:'save', name:'关闭公告', folder:'游戏', input });
    await expect(request('library')).resolves.toMatchObject({ cases: [{ input: {
      goal: '关闭公告', rules: { actWhen:'右上角叉号可见', stopWhen:'被遮挡', passWhen:'公告消失' },
    } }] });
  } finally {
    rmSync(ports.root,{recursive:true,force:true});
    ports.root='';
  }
});

it('binds a foreground hold only to one explicit Windows run without changing defaults', async () => {
  ports.root = mkdtempSync(join(tmpdir(), 'cindy-window-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const waitForForeground = vi.fn();
    registerCindyTest(async () => ({
      testTarget: run, listTargets: async () => [{ id: '9-8-7', title: 'Game' }], waitForForeground,
    }));
    await expect(request('status')).resolves.toMatchObject({ windowRunOptions: true });
    const driver = { call: vi.fn(), close: vi.fn(async () => {}) };
    ports.driver.mockResolvedValue(driver);
    await request('defaults', { execution, decision });
    const db = await callCindyTest({ op: 'save', name: 'Map', folder: 'games',
      input: { target: 'window', windowTitle: 'Game', count: 2, goal: 'Open map' } }) as { cases: { id: string }[] };
    const args = { op: 'runCase', id: db.cases[0].id };
    await callCindyTest({ ...args, foreground: true, executionOnly: true });
    expect(waitForForeground).not.toHaveBeenCalled();
    expect(ports.driver).toHaveBeenCalledWith('9-8-7', expect.any(AbortSignal), expect.any(Function), 'foreground');
    expect(run.mock.lastCall?.[0].decision).toBeUndefined();
    expect(run.mock.lastCall?.[2]).toMatchObject({ foreground: { holdMs: 180 }, cua: driver.call });
    expect(run.mock.lastCall?.[2]).not.toHaveProperty('backgroundHoldMs');
    await callCindyTest(args);
    expect(ports.driver.mock.lastCall?.[3]).toBe('background');
    expect(run.mock.lastCall?.[2].foreground).toBeUndefined();
    expect(run.mock.lastCall?.[2]).not.toHaveProperty('backgroundHoldMs');
    expect(run.mock.lastCall?.[0]).not.toHaveProperty('decision');
    expect(driver.close).toHaveBeenCalledTimes(2);
    ports.driver.mockResolvedValueOnce(undefined);
    await expect(callCindyTest({ ...args, foreground: true })).rejects.toThrow('CINDY_TEST_REQUEST_FAILED');
    await expect(callCindyTest({ ...args, foreground: 'true' })).rejects.toThrow('INVALID_CASE');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    await expect(request('status')).resolves.not.toHaveProperty('windowRunOptions');
    await expect(callCindyTest({ ...args, foreground: true })).rejects.toThrow('INVALID_CASE');
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    rmSync(ports.root, { recursive: true, force: true });
    ports.root = '';
  }
});

it('waits for the exact foreground window only on a client run and cancels without input', async () => {
  ports.root = mkdtempSync(join(tmpdir(), 'cindy-front-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    ports.handle.mockClear();
    const waitForForeground = vi.fn<NonNullable<Runtime['waitForForeground']>>();
    const listTargets = async () => [{ id: '9-8-7', title: 'Game' }];
    registerCindyTest(async () => ({ testTarget: run, listTargets, waitForForeground }));
    const driver = { call: vi.fn(), close: vi.fn(async () => {}) };
    ports.driver.mockResolvedValue(driver);
    const db = await request('save', { name: 'Map', folder: 'games',
      input: { target: 'window', windowTitle: 'Game', count: 2, goal: 'Click map then click back' } }) as { cases: { id: string }[] };
    const args = { id: db.cases[0].id, foreground: true, executionOnly: true };
    const terra = { ...decision, agentDeviceId: 'share:demo', model: 'gpt-6.1-terra' };
    await request('defaults', { execution: terra, decision });
    let ready!: () => void;
    const waiting = new Promise<void>(resolve => { ready = resolve; });
    waitForForeground.mockImplementationOnce(async (_, signal) => {
      ready();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const pending = request('runCase', args);
    await waiting;
    expect(waitForForeground).toHaveBeenCalledWith('9-8-7', expect.any(AbortSignal));
    expect(timeout).toHaveBeenCalledWith(20_000);
    await expect(request('status')).resolves.toMatchObject({ running: true });
    await request('stop');
    await expect(pending).rejects.toThrow('CINDY_TEST_REQUEST_FAILED');
    expect(sender.listenerCount('destroyed')).toBe(0);
    waitForForeground.mockRejectedValueOnce(Error('WINDOW_LOST'));
    await expect(request('runCase', args)).rejects.toThrow('CINDY_TEST_REQUEST_FAILED');
    expect(ports.driver).not.toHaveBeenCalled();
    expect(ports.vision).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    await request('runCase', args);
    expect(ports.vision.mock.lastCall?.[3]).toBe(true);
    expect(ports.driver.mock.lastCall?.[3]).toBe('foreground');
    expect(run.mock.lastCall?.[0].id).toBe('9-8-7');
    expect(run.mock.lastCall?.[2].foreground).toEqual({ holdMs: 180 });
    ports.driver.mockResolvedValueOnce(undefined);
    await request('runCase', { id: args.id });
    expect(ports.vision.mock.lastCall?.[3]).toBe(true);
    expect(waitForForeground).toHaveBeenCalledTimes(3);
    expect(run.mock.lastCall?.[2]).not.toHaveProperty('backgroundHoldMs');
    expect(run.mock.lastCall?.[2].foreground).toBeUndefined();
    expect(run.mock.lastCall?.[0]).not.toHaveProperty('decision');
  } finally {
    timeout.mockRestore();
    Object.defineProperty(process, 'platform', platform);
    rmSync(ports.root, { recursive: true, force: true });
    ports.root = '';
  }
});

it('keeps the shared Terra override local to the selected run and validates both routes on the same share', async () => {
  ports.root = mkdtempSync(join(tmpdir(), 'cindy-terra-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    ports.handle.mockClear();
    registerCindyTest(async () => ({ testTarget: run, listTargets: async () => [{ id: '9-8-7', title: 'Game' }] }));
    const api = cindyTestWindowApi({
      invoke: async (channel, action, payload) => {
        expect(channel).toBe(CINDY_TEST_LOCAL);
        return request(action, payload);
      },
    });
    const source = { ...decision, agentDeviceId: 'share:demo', model: 'gpt-6.3-astra' };
    const terra = { ...source, model: 'gpt-6.1-terra' };
    const provider = {
      id: source.providerId, connected: true, agents: ['codex'], routing: { codex: {} },
      models: { codex: [source, terra].map(item => ({ id: item.model, efforts: [] })) },
    };
    const share = { providerId: source.providerId, hostOnline: true, status: 'active' };
    ports.share.mockReturnValue(share);
    ports.catalog.mockResolvedValue({ stale: false, views: [provider] });
    await request('defaults', { execution: source, decision });
    const draft = { name: 'Map', folder: 'games',
      input: { target: 'window', windowTitle: 'Game', count: 3, goal: '点击地图，再点击返回' } };
    const db = await request('save', draft) as { cases: { id: string }[] };
    const id = db.cases[0].id;
    const terraFor = encodeCatalogModelPin(source);
    await expect(api.terraChoice()).resolves.toBe(terraFor);
    expect(ports.share).toHaveBeenCalledWith('demo');
    expect(ports.catalog).toHaveBeenCalledWith('share:demo', { live: true, preSend: expect.any(Function) });
    const options = { terraFor, executionOnly: true } as const;
    await expect(callCindyTest({ op: 'runCase', id, ...options })).rejects.toThrow('INVALID_CASE');
    await expect(api.runWindowCase(id, { terraFor })).rejects.toThrow('INVALID_CASE');
    await expect(api.runWindowCase(id, { ...options, terraFor: 'another' })).rejects.toThrow('INVALID_CASE');
    ports.share.mockReturnValueOnce({ ...share, status: 'revoked' });
    await expect(api.runWindowCase(id, options)).rejects.toThrow('CINDY_TEST_REQUEST_FAILED');
    ports.share.mockReturnValueOnce({ ...share, providerId: 'other' });
    await expect(api.terraChoice()).resolves.toBeUndefined();
    ports.catalog.mockResolvedValueOnce({ stale: true, views: [provider] });
    await expect(api.terraChoice()).resolves.toBeUndefined();
    for (const model of provider.models.codex) {
      ports.catalog.mockResolvedValueOnce({ stale: false, views: [{ ...provider, models: { codex: [model] } }] });
      await expect(api.terraChoice()).resolves.toBeUndefined();
    }
    expect(ports.driver).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    await api.runWindowCase(id, options);
    expect(run.mock.lastCall?.[0].execution).toEqual(terra);
    expect(run.mock.lastCall?.[0].decision).toBeUndefined();
    expect(ports.vision.mock.lastCall?.[3]).toBe(true);
    for (const goal of ['按一次 Tab，再按 Tab 返回', '点击后拖动滑块', 'Click menu then press Enter', '只读检查窗口']) {
      await request('save', { ...draft, id, input: { ...draft.input, goal } });
      await api.runWindowCase(id, options);
      expect(ports.vision.mock.lastCall?.[3]).toBe(false);
    }
    await api.runWindowCase(id, {});
    expect(run.mock.lastCall?.[0]).toMatchObject({ execution: source });
    expect(run.mock.lastCall?.[0]).not.toHaveProperty('decision');
    await expect(request('library')).resolves.toMatchObject({ defaults: { execution: source, decision } });
  } finally {
    Object.defineProperty(process, 'platform', platform);
    rmSync(ports.root, { recursive: true, force: true });
    ports.root = '';
  }
});

it.each([false, true])('keeps gamepad cases foreground-only on shared Terra without mouse input (tracking=%s)', async tracking => {
  ports.root = mkdtempSync(join(tmpdir(), 'cindy-pad-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    ports.handle.mockClear();
    const waitForForeground = vi.fn();
    registerCindyTest(async () => ({
      listTargets: async () => [{ id: '9-8-7', title: 'Game' }], testTarget: run, waitForForeground,
    }));
    const source = { ...decision, agentDeviceId: 'share:demo', model: 'gpt-6.3-astra' };
    const terra = { ...source, model: 'gpt-6.1-terra' };
    const provider = {
      id: source.providerId, connected: true, agents: ['codex'], routing: { codex: {} },
      models: { codex: [source, terra].map(item => ({ id: item.model, efforts: [] })) },
    };
    ports.share.mockReturnValue({ providerId: source.providerId, hostOnline: true, status: 'active' });
    ports.catalog.mockResolvedValue({ stale: false, views: [provider] });
    const sampler = vi.fn();
    ports.sampler.mockReturnValue(sampler);
    const close = vi.fn(async () => {});
    ports.vision.mockReturnValue({ close, invoke: vi.fn() });
    const rules = { actWhen: '在平地上移动', stopWhen: '弹窗或失焦', passWhen: '进入店内' };
    const input = {
      target: 'window', windowTitle: 'Game', count: 8, goal: '进入店内', control: 'gamepad', rules,
      ...(tracking ? { tracking: true } : {}),
    };
    const draft = { op: 'save', name: 'Store', folder: 'games', input };
    for (const change of [{ target: 'site' }, { rules: undefined }, { control: 'mouse' }, { replay: 'abc' },
      { rules: { ...rules, stopWhen: ' ' } }, { tracking: true, control: undefined }, { tracking: false }, { tracking: 'yes' }]) {
      await expect(callCindyTest({ ...draft, input: { ...input, ...change } })).rejects.toThrow('INVALID_CASE');
    }
    await expect(request('run', input)).rejects.toThrow('INVALID_CASE');
    const db = await callCindyTest(draft) as { cases: { id: string }[] };
    expect(db.cases[0]).toMatchObject({ input });
    const args = { op: 'runCase', id: db.cases[0].id };
    const options = { foreground: true, executionOnly: true, terraFor: encodeCatalogModelPin(source) };
    await request('defaults', { execution: source, decision });
    await expect(callCindyTest(args)).rejects.toThrow('GAMEPAD_FOREGROUND_REQUIRED');
    await expect(request('runCase', { ...args, foreground: true })).rejects.toThrow('GAMEPAD_TERRA_REQUIRED');
    ports.share.mockReturnValueOnce(undefined);
    await expect(callCindyTest({ ...args, foreground: true })).rejects.toThrow('GAMEPAD_TERRA_REQUIRED');
    expect(run).not.toHaveBeenCalled();
    await callCindyTest({ ...args, foreground: true });
    expect(waitForForeground).not.toHaveBeenCalled();
    expect(run.mock.lastCall?.[0]).toMatchObject({ ...input, execution: terra, id: '9-8-7' });
    expect(run.mock.lastCall?.[0].decision).toBeUndefined();
    expect(run.mock.lastCall?.[2]).toMatchObject({ foreground: {}, sampleWindow: sampler, invoke: expect.any(Function) });
    expect(run.mock.lastCall?.[2].cua).toBeUndefined();
    expect(ports.vision).toHaveBeenCalledWith(terra, expect.any(AbortSignal), expect.any(Function), true, true, tracking, undefined);
    await request('runCase', { ...args, ...options });
    expect(waitForForeground).toHaveBeenCalledWith('9-8-7', expect.any(AbortSignal));
    await expect(request('library')).resolves.toMatchObject({ defaults: { execution: source, decision } });
    ports.catalog.mockResolvedValue({ stale: false, views: [{
      ...provider, models: { codex: [{ id: terra.model, efforts: ['low'] }] },
    }] });
    await request('defaults', { execution: terra, decision });
    await callCindyTest({ ...args, foreground: true });
    expect(ports.vision).toHaveBeenLastCalledWith(terra, expect.any(AbortSignal), expect.any(Function), true, true, tracking, tracking ? 'low' : undefined);
    expect(run.mock.lastCall?.[0].decision).toBeUndefined();
    expect(close).toHaveBeenCalledTimes(3);
    expect(ports.driver).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    rmSync(ports.root, { recursive: true, force: true });
    ports.root = '';
  }
});

it('reads updated rules on each run in the same process', async () => {
  ports.root = mkdtempSync(join(tmpdir(), 'cindy-rules-'));
  try {
    await request('defaults', { decision, execution });
    const draft = { op: 'save', folder: '游戏', name: '手表', input: { ...basic, goal: '检查手表' } };
    const rules = { actWhen: '显示手表时打开', stopWhen: '出现弹窗', passWhen: '出现菜单' };
    const save = (changes: typeof rules, id?: string) => callCindyTest({
      ...draft, id, input: { ...draft.input, rules: changes },
    });
    const db = await save(rules) as { cases: Array<{ id: string }> };
    const id = db.cases[0].id;
    await callCindyTest({op:'runCase',id});
    const updated = { ...rules, passWhen: '关闭菜单后回到主界面' };
    await save(updated, id);
    await callCindyTest({op:'runCase',id});
    expect(run.mock.calls.map(([input]) => input.rules)).toEqual([rules, updated]);
    await expect(save({...rules, stopWhen:'  '}, id)).rejects.toThrow();
  } finally {
    rmSync(ports.root,{recursive:true,force:true});
    ports.root='';
  }
});

it('runs an execution-only case and returns measured calls to the agent', async () => {
  ports.root = mkdtempSync(join(tmpdir(), 'cindy-single-'));
  try {
    const input = { ...basic, goal: '检查菜单' };
    const saved = await callCindyTest({ op: 'save', folder: '游戏', name: '菜单', input }) as { cases: Array<{id: string}> };
    await request('defaults', { execution });
    const calls = { decision: 0, execution: 2 };
    run.mockResolvedValueOnce({ ...data, calls });
    await expect(callCindyTest({ op: 'runCase', id: saved.cases[0].id })).resolves.toMatchObject({ calls });
    expect(run.mock.lastCall?.[0]).toMatchObject({ ...input, execution });
    expect(run.mock.lastCall?.[0].decision).toBeUndefined();
    await expect(request('run', { ...input, decision })).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(ports.root, { recursive: true, force: true });
    ports.root = '';
  }
});

it('returns an empty decision list to older clients', async () => {
  expect(await request('decisionChoices')).toEqual([]);
});

it.each([false, true])('ignores legacy planning routes and only dispatches visual execution, remote=%s', async remote => {
  const plan = remote ? { ...decision, agentDeviceId: 'peer' } : decision;
  const frame = Buffer.from('frame');
  run.mockImplementation(async (input, signal, { invoke }) => {
    expect(input).not.toHaveProperty('decision');
    await expect(invoke!('decision', 'plan', undefined, signal)).rejects.toThrow('CINDY_TEST_EXECUTION_ONLY');
    await expect(invoke!('decision', 'plan', frame, signal)).rejects.toThrow('CINDY_TEST_EXECUTION_ONLY');
    await invoke!('execution', 'watch', frame, signal);
    return data;
  });
  await request('run', { ...custom, decision: plan });
  expect(ports.remote).not.toHaveBeenCalled();
  expect(ports.decide).not.toHaveBeenCalled();
  expect(ports.local).toHaveBeenCalledExactlyOnceWith(execution, 'watch', frame, expect.any(AbortSignal));
  await expect(request('run', { ...custom, execution: { ...execution, agentDeviceId: 'peer' } })).rejects.toThrow();
  expect(run).toHaveBeenCalledTimes(1);
});

it.each(['site', 'android', 'vm'] as const)('runs saved %s cases with the execution model alone', async target => {
  ports.root = mkdtempSync(join(tmpdir(), 'cindy-execution-'));
  try {
    const legacy = { ...decision, agentDeviceId: 'offline' };
    await request('defaults', { execution, decision: legacy });
    const input = { target, goal: 'check', count: 2, ...(target === 'site' ? { url: 'https://example.org/' } : { id: 'test' }) };
    const db = await request('save', { input, name: 'example' }) as { cases: { id: string }[] };
    const args = { id: db.cases[0].id };
    await request('runCase', args);
    await callCindyTest({ ...args, op: 'runCase' });
    expect(run).toHaveBeenCalledTimes(2);
    for (const [actual] of run.mock.calls) {
      expect(actual).toMatchObject({ ...input, execution });
      expect(actual).not.toHaveProperty('decision');
    }
    await expect(request('library')).resolves.toMatchObject({ defaults: { execution, decision: legacy } });
  } finally {
    rmSync(ports.root, { recursive: true, force: true });
    ports.root = '';
  }
});

it.each(['stop', 'destroyed'])('cancels in-flight model calls on %s and releases the run lock', async action => {
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  ports.local.mockImplementation(async (_, __, ___, signal: AbortSignal) => {
    ready();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  run.mockImplementationOnce(async (_, __, { invoke }) => {
    await invoke!('execution', 'watch', Buffer.from('frame'), new AbortController().signal);
    return data;
  });
  const pending = request('run', custom);
  await started;
  await expect(request('run', basic)).rejects.toThrow();
  if (action === 'stop') await request('stop');
  else sender.emit('destroyed');
  await expect(pending).rejects.toThrow('CINDY_TEST_REQUEST_FAILED');
  expect(sender.listenerCount('destroyed')).toBe(0);
  await expect(request('status')).resolves.toMatchObject({ running: false });
  await expect(request('run', basic)).resolves.toMatchObject({ report: id });
});

it.each([false, true])('drops late results and reports after session invalidation, owner change=%s', async changed => {
  await request('run', basic);
  run.mockImplementationOnce(async (_, signal) => {
    ports.invalidate.mock.calls[0][0]();
    if (changed) ports.lifetime++;
    expect(signal.aborted).toBe(true);
    return data;
  });
  await expect(request('run', basic)).rejects.toThrow();
  await expect(request('status')).resolves.toEqual({
    running: false, result: undefined, ...(process.platform === 'win32' ? { windowRunOptions: true, sharedTerraOnce: true, gamepad: true } : {}),
  });
  await expect(request('report', id)).rejects.toThrow();
  await expect(request('run', { ...basic, replay: id })).rejects.toThrow();
  expect(ports.openPath).not.toHaveBeenCalled();
});

it('only opens the generated report under the current owner and accepts its replay', async () => {
  await expect(request('report', id)).rejects.toThrow();
  run.mockResolvedValueOnce({ ...data, report: '/reports/../index.html' });
  await expect(request('run', basic)).rejects.toThrow();
  await request('run', basic);
  await expect(request('report', '../index.html')).rejects.toThrow();
  await request('report', id);
  expect(ports.openPath).toHaveBeenCalledExactlyOnceWith(join('account-1', 'cindy-test', 'reports', id, 'index.html'));
  await request('run', { ...basic, replay: id });
  expect(run.mock.lastCall?.[0].replay).toBe(id);
});
