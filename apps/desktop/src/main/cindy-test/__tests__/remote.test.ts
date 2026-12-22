import { beforeEach, expect, it, vi } from 'vitest';
import { invokeRemote, invokeDecision, listRemoteChoices } from '../remote.js';

const mocks = vi.hoisted(() => ({ evaluate: vi.fn(), list: vi.fn() }));
vi.mock('../../cindy-evaluate/service.js', () => ({ callEvaluate: mocks.evaluate }));
vi.mock('../../cindy-evaluate/remoteDecisions.js', () => ({
  listRemoteDecisionModels: mocks.list,
}));

const route = {
  model: 'selected',
  agentDeviceId: 'remote',
  providerId: 'provider',
  agentKind: 'pi',
} as const;
const signal = new AbortController().signal;
const prompt = (input: object) => 'test\n' + JSON.stringify({ goal: '检查计数', ...input });
const plan = prompt({ maxClicks: 3 });
const click = prompt({
  proposal: { action: 'click', x: 3, y: 4, label: '目标', observation: '计数为零' },
});
const done = prompt({ proposal: { action: 'done', observation: '计数为一' } });
const reply = (choice: string, confidence = 0.95) => ({
  ok: true,
  source: 'remote',
  agent_device_id: 'remote',
  answers: { review: { type: 'choice', choice, confidence } },
});

beforeEach(() => {
  vi.clearAllMocks();
});

it.each(['xd', 'own-provider'])('uses the chosen decision backend %s', async (providerId) => {
  const selected = { providerId, model: 'selected', agentKind: 'codex' } as const;
  const result = {
    ok: true,
    model: 'selected',
    answers: reply('approve').answers,
    ...(providerId === 'xd' ? {} : { source: 'own', provider_id: providerId }),
  };
  mocks.evaluate.mockResolvedValueOnce(result);
  expect(JSON.parse(await invokeDecision(selected, click, undefined, signal))).toEqual({
    verdict: 'approve',
  });
  expect(mocks.evaluate.mock.calls[0][0]).toMatchObject({
    action: 'decisions',
    provider_id: providerId,
    model_id: 'selected',
  });
  mocks.evaluate.mockResolvedValueOnce({ ...result, model: 'other' });
  await expect(invokeDecision(selected, click, undefined, signal)).rejects.toThrow();
});

it('applies the case rules at planning and review without accepting a weak verdict', async () => {
  const rules = { actWhen: '看见公告关闭按钮', stopWhen: '发现遮挡', passWhen: '看见首页' };
  mocks.evaluate.mockResolvedValueOnce(reply('interact')).mockResolvedValueOnce(reply('pass', 0.3));
  const planResult = await invokeRemote(route, prompt({ maxClicks: 1, rules }), undefined, signal);
  expect(JSON.parse(planResult)).toEqual({ plan: rules.actWhen, acceptance: rules.passWhen });
  const review = await invokeRemote(
    route,
    prompt({ rules, proposal: { action: 'done', observation: '首页' } }),
    undefined,
    signal,
  );
  expect(JSON.parse(review)).toEqual({ action: 'stop' });
  expect(JSON.parse(mocks.evaluate.mock.calls[1][0].state).rules).toEqual(rules);
});

it('读取远程决策列表并保留设备、模型和供应商', async () => {
  mocks.list.mockResolvedValueOnce([
    {
      id: 'selected',
      agent_device_id: 'remote',
      provider_id: 'provider',
      device_name: '电脑',
      name: '模型',
    },
  ]);
  expect(await listRemoteChoices()).toEqual([
    { model: 'selected', agentDeviceId: 'remote', providerId: 'provider', name: '电脑 · 模型' },
  ]);
});

it('通过已有决策接口规划、审批和验收，不发送截图或坐标指令', async () => {
  mocks.evaluate
    .mockResolvedValueOnce(reply('interact'))
    .mockResolvedValueOnce(reply('approve'))
    .mockResolvedValueOnce(reply('pass'));
  expect(JSON.parse(await invokeRemote(route, plan, undefined, signal))).toEqual({
    plan: expect.any(String),
    acceptance: expect.any(String),
  });
  expect(JSON.parse(await invokeRemote(route, click, undefined, signal))).toEqual({
    verdict: 'approve',
  });
  expect(JSON.parse(await invokeRemote(route, done, undefined, signal))).toEqual({
    verdict: 'pass',
  });
  expect(mocks.evaluate).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'decisions',
      agent_device_id: 'remote',
      provider_id: 'provider',
      model_id: 'selected',
      questions: { review: expect.objectContaining({ type: 'choice' }) },
    }),
    expect.objectContaining({ signal }),
  );
  await expect(mocks.evaluate.mock.calls[0][1].readImage('local')).rejects.toThrow(
    'REMOTE_DECISION_ONLY',
  );
});

it('拒绝图片、非远程路由和取消后的调用', async () => {
  await expect(invokeRemote(route, click, Buffer.from('image'), signal)).rejects.toThrow(
    'REMOTE_DECISION_ONLY',
  );
  await expect(
    invokeRemote({ ...route, agentDeviceId: 'local' }, click, undefined, signal),
  ).rejects.toThrow('REMOTE_DECISION_ONLY');
  await expect(invokeRemote(route, click, undefined, AbortSignal.abort())).rejects.toThrow();
  expect(mocks.evaluate).not.toHaveBeenCalled();
});

const watch = { left: 1, top: 5, width: 10, height: 10, below: 80, pixels: 12 };
it.each([
  { action: 'key', key: 'Space', watch },
  { action: 'drag', x: 0, y: 1, toX: 42, toY: 66 },
  { action: 'scroll', x: 2, y: 6, deltaY: -240 },
  ...['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].map((key) => ({
    action: 'key',
    key,
  })),
])('只允许审批安全动作 $action，不将审批当作任务完成', async (proposal) => {
  const request = prompt({
    width: 80,
    height: 80,
    proposal: { ...proposal, observation: '目标可见' },
  });
  mocks.evaluate.mockResolvedValueOnce(reply('approve')).mockResolvedValueOnce(reply('pass'));
  expect(JSON.parse(await invokeRemote(route, request, undefined, signal))).toEqual({
    verdict: 'approve',
  });
  expect(JSON.parse(await invokeRemote(route, request, undefined, signal))).toEqual({
    action: 'stop',
  });
});

it('拒绝越界、无效或混合动作，不调用远程模型', async () => {
  for (const proposal of [
    { action: 'drag', x: 2, y: 1, toX: 80, toY: 3 },
    { action: 'scroll', x: 2, y: 1, deltaY: 0 },
    { action: 'key', key: 'Enter' },
    { action: 'key', key: 'Space', watch: { ...watch, pixels: 101 } },
    { action: 'key', key: 'Space', watch: { ...watch, width: 80 } },
    { action: 'key', key: 'ArrowUp', watch: { ...watch, below: 1.2 } },
    { action: 'key', key: 'Space', modifiers: ['Meta'] },
    { action: 'click', x: 0, y: 0, key: 'Space' },
    { action: 'done', x: 0 },
    { action: 'type', text: 'a' },
  ]) {
    const request = prompt({
      width: 80,
      height: 80,
      proposal: { ...proposal, observation: '目标可见' },
    });
    expect(JSON.parse(await invokeRemote(route, request, undefined, signal))).toEqual({
      action: 'stop',
    });
  }
  expect(mocks.evaluate).not.toHaveBeenCalled();
});

it('不将越权或不确定的结果转换为通过，失败时不回退或重试', async () => {
  for (const response of [reply('approve'), reply('pass', 0.5), reply('stop')]) {
    mocks.evaluate.mockResolvedValueOnce(response);
    expect(JSON.parse(await invokeRemote(route, done, undefined, signal))).toEqual({
      action: 'stop',
    });
  }
  mocks.evaluate.mockResolvedValueOnce({ ok: false });
  await expect(invokeRemote(route, click, undefined, signal)).rejects.toThrow('REMOTE_UNAVAILABLE');
  expect(mocks.evaluate).toHaveBeenCalledTimes(4);
});

it('keeps observation, action and verification separate and retains the preceding evidence', async () => {
  mocks.evaluate
    .mockResolvedValueOnce(reply('interact'))
    .mockResolvedValueOnce(reply('approve'))
    .mockResolvedValueOnce(reply('pass'));
  const history = [{ action: 'click', x: 3, y: 4 }];
  const observations = ['计数为零'];
  const verification = prompt({
    history,
    observations,
    proposal: { action: 'done', observation: '计数为一' },
  });
  for (const input of [plan, click, verification])
    await invokeRemote(route, input, undefined, signal, true);
  const reviews = mocks.evaluate.mock.calls.map(([request]) => request.questions.review);
  expect(reviews.map((review) => Object.keys(review.criteria).sort())).toEqual([
    ['interact', 'stop'],
    ['approve', 'stop'],
    ['pass', 'stop'],
  ]);
  expect(new Set(reviews.map((review) => review.instructions)).size).toBe(3);
  expect(JSON.parse(mocks.evaluate.mock.calls[2][0].state)).toMatchObject({
    history,
    observations,
    observation: '计数为一',
  });
});

it('distinguishes a weak decision from a refusal without retrying or authorizing input', async () => {
  mocks.evaluate
    .mockResolvedValueOnce(reply('interact', 0.36))
    .mockResolvedValueOnce(reply('stop'));
  await expect(invokeRemote(route, plan, undefined, signal, true)).rejects.toThrow(
    'CINDY_TEST_DECISION_LOW_CONFIDENCE',
  );
  await expect(invokeRemote(route, click, undefined, signal, true)).rejects.toThrow(
    'CINDY_TEST_DECISION_DENIED',
  );
  expect(mocks.evaluate).toHaveBeenCalledTimes(2);
});
