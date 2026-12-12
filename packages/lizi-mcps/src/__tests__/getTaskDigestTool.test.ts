import { describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import {
  boundTaskDigest,
  registerGetTaskDigestTool,
  TASK_DIGEST_MAX_BYTES,
  type TaskDigestWire,
} from '../xdt-helper/get_task_digest.js';
import type { XdtHelperHistoryDeps } from '../xdt-helper/_history_types.js';

function parse(result: { content: Array<{ type: string; text?: string }> }) {
  const block = result.content[0];
  if (block?.type !== 'text' || typeof block.text !== 'string') throw new Error('text expected');
  return { text: block.text, json: JSON.parse(block.text) as Record<string, unknown> };
}

const longText = '这件任务在等用户确认是否删除旧的数据表并迁移索引'.repeat(30);
const digest: TaskDigestWire = {
  session_id: 'laptop::s-9',
  device: 'MacBook',
  title: '修登录'.repeat(80),
  phase: 'waiting-answer',
  elapsed_minutes: 12,
  idle_minutes: 12,
  tool_in_flight: true,
  last_user_ask: longText,
  last_assistant_line: longText,
  pending_question: longText,
  error: longText,
  current_route: { harness: 'codex', provider_id: 'openai', model: 'gpt-5.5', effort: 'high', fast: false },
  runtime_generation: null,
  suggested_route: { harness: 'claude-code', provider_id: null, model: 'claude-opus-5-5', effort: 'high', fast: false },
  pr_status: longText,
  queued_count: 1,
  follower_bot_id: 'cindy-default',
  creator_bot_id: null,
};

function setup(history: Partial<XdtHelperHistoryDeps>) {
  const reg = new XdtHelperToolRegistry();
  registerGetTaskDigestTool(reg, {
    history: history as XdtHelperHistoryDeps,
    getSessionContext: () => ({ sessionId: 'bot-main', agentKind: 'claude-code', workingDir: '/w' }),
  });
  return reg;
}

describe('get_task_digest', () => {
  it('keeps every text field within 300 characters and the whole reply within 2KB', async () => {
    const taskDigest = vi.fn(async () => ({ ok: true as const, digest }));
    const sessionUrl = 'cindy://session/s-9?device=laptop';
    const buildUrl = vi.fn(() => sessionUrl);
    const reg = setup({ taskDigest, sessionUrl: buildUrl });
    const { text, json } = parse(await reg.call('get_task_digest', { session_id: 'laptop::s-9' }));
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(TASK_DIGEST_MAX_BYTES);
    expect(json).toMatchObject({ ok: true, session_id: 'laptop::s-9', phase: 'waiting-answer', queued_count: 1, tool_in_flight: true });
    for (const key of ['last_user_ask', 'last_assistant_line', 'pending_question', 'error', 'pr_status'] as const) {
      const value = json[key];
      if (value !== null) expect(Array.from(String(value)).length).toBeLessThanOrEqual(300);
    }
    expect(taskDigest).toHaveBeenCalledWith({ sessionId: 'laptop::s-9', callerSessionId: 'bot-main' });
    expect(json.sessionUrl).toBe(sessionUrl);
    expect(buildUrl).toHaveBeenCalledWith('laptop::s-9');
  });

  it('leaves a short digest untouched', () => {
    const short = { ...digest, title: '修登录', last_user_ask: '先修登录', last_assistant_line: '好', pending_question: null, error: null, pr_status: null };
    expect(boundTaskDigest(short)).toEqual(short);
  });

  it('preserves current_route.model_group when within budget and trims it under extreme pressure', () => {
    const withGroup: TaskDigestWire = {
      ...digest,
      title: '修登录',
      last_user_ask: '把模型换成专家',
      last_assistant_line: '已切换',
      pending_question: null,
      error: null,
      pr_status: null,
      current_route: {
        ...digest.current_route!,
        model_group: { id: 'expert', name: '专家' },
      },
    };
    expect(boundTaskDigest(withGroup).current_route?.model_group).toEqual({ id: 'expert', name: '专家' });

    const oversized: TaskDigestWire = {
      ...withGroup,
      current_route: {
        ...digest.current_route!,
        model_group: { id: 'expert', name: '专'.repeat(600) },
      },
    };
    const bounded = boundTaskDigest(oversized);
    expect(new TextEncoder().encode(JSON.stringify(bounded)).length).toBeLessThanOrEqual(TASK_DIGEST_MAX_BYTES);
    expect(bounded.current_route?.model_group).toBeUndefined();
  });

  it.each([false, true])('retains the opening and final blocker of a long reply (budget pressure=%s)', async (pressure) => {
    const opening = '构建进展：';
    const conclusion = '最终结果：部署失败，需要回滚。';
    const raw = {
      ...digest,
      title: '部署结果',
      last_user_ask: pressure ? longText : '检查部署结果',
      last_assistant_line: `${opening}${'正在检查日志与测试结果。'.repeat(80)}\n${conclusion}`,
      pending_question: pressure ? longText : null,
      error: pressure ? longText : null,
      pr_status: pressure ? longText : null,
    };
    const reg = setup({ taskDigest: async () => ({ ok: true as const, digest: raw }) });
    const { text, json } = parse(await reg.call('get_task_digest', { session_id: raw.session_id }));
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(TASK_DIGEST_MAX_BYTES);
    const reply = String(json.last_assistant_line);
    expect(reply.startsWith(opening)).toBe(true);
    expect(reply.endsWith(conclusion)).toBe(true);
    expect(Array.from(reply).length).toBeLessThanOrEqual(pressure ? 299 : 300);
  });

  it.each([false, true])('omits a long optional URL without sacrificing digest content (text pressure=%s)', async (pressure) => {
    const short = {
      ...digest,
      title: '修登录',
      last_user_ask: '先修登录',
      last_assistant_line: '登录修复完成，等待部署确认。',
      pending_question: '是否部署？',
      error: null,
      pr_status: '等待审阅',
    };
    const raw = pressure ? digest : short;
    const taskDigest = async () => ({ ok: true as const, digest: raw });
    const baseline = parse(await setup({ taskDigest }).call('get_task_digest', { session_id: raw.session_id }));
    const reg = setup({
      taskDigest,
      sessionUrl: () => `cindy://session/laptop::s-9?${'x'.repeat(1600)}`,
    });
    const result = await reg.call('get_task_digest', { session_id: raw.session_id });
    const { text, json } = parse(result);
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(TASK_DIGEST_MAX_BYTES);
    expect(json).toEqual(baseline.json);
    if (!pressure) expect(json).toEqual({ ok: true, ...short });
    expect(json.suggested_route).toEqual(raw.suggested_route);
    expect(json).not.toHaveProperty('sessionUrl');
  });

  it('returns a small explicit error when required metadata cannot fit the byte budget', async () => {
    const raw = {
      ...digest,
      current_route: { ...digest.current_route!, model: 'm'.repeat(4096) },
    };
    const reg = setup({ taskDigest: async () => ({ ok: true as const, digest: raw }) });
    const result = await reg.call('get_task_digest', { session_id: raw.session_id });
    const { text, json } = parse(result);
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(TASK_DIGEST_MAX_BYTES);
    expect(json).toMatchObject({ ok: false, errorCode: 'DIGEST_TOO_LARGE' });
    expect(result.isError).toBe(true);
  });

  it('refuses a task outside a scoped caller\'s readable history and passes host errors through', async () => {
    const taskDigest = vi.fn(async () => ({ ok: false as const, errorCode: 'NOT_FOUND' as const, message: 'gone' }));
    const scoped = setup({
      taskDigest,
      resolveSessionScope: async () => ({ ok: true as const, sessionIds: ['mine'] }),
    });
    expect(parse(await scoped.call('get_task_digest', { session_id: 'someone-else' })).json)
      .toMatchObject({ ok: false, errorCode: 'HISTORY_SCOPE_DENIED' });
    expect(taskDigest).not.toHaveBeenCalled();
    expect(parse(await scoped.call('get_task_digest', { session_id: 'mine' })).json)
      .toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
  });

  it('is not offered by hosts that cannot build a digest', () => {
    expect(setup({}).has('get_task_digest')).toBe(false);
  });

  it('preserves route source and last_route_change normally, and sheds them cleanly under 2KB pressure', async () => {
    const withAttribution: TaskDigestWire = {
      ...digest,
      title: '跨机任务',
      last_user_ask: '继续跑',
      last_assistant_line: '已切换',
      pending_question: null,
      error: null,
      pr_status: null,
      current_route: {
        ...digest.current_route!,
        provider_device_id: 'mac-studio',
        source_kind: 'device',
        provider_device_name: 'Mac Studio',
      },
      last_route_change: {
        at: '2026-11-28T10:00:00.000Z',
        by: 'model-group',
        reason: 'provider_safety_refusal',
        from: { harness: 'claude-code', model: 'claude-opus-4-6', provider_id: 'anthropic', provider_device_id: 'local' },
        to: { harness: 'codex', model: 'gpt-5.5', provider_id: 'openai', provider_device_id: 'mac-studio' },
      },
    };
    const reg = setup({ taskDigest: async () => ({ ok: true as const, digest: withAttribution }) });
    const normal = parse(await reg.call('get_task_digest', { session_id: withAttribution.session_id }));
    expect(new TextEncoder().encode(normal.text).length).toBeLessThanOrEqual(TASK_DIGEST_MAX_BYTES);
    expect(normal.json).toMatchObject({
      ok: true,
      current_route: { provider_device_id: 'mac-studio', source_kind: 'device', provider_device_name: 'Mac Studio' },
      last_route_change: { by: 'model-group', reason: 'provider_safety_refusal' },
    });

    const tight: TaskDigestWire = {
      ...withAttribution,
      current_route: { ...withAttribution.current_route!, model: 'm'.repeat(1450) },
    };
    const tightReg = setup({ taskDigest: async () => ({ ok: true as const, digest: tight }) });
    const squeezed = parse(await tightReg.call('get_task_digest', { session_id: tight.session_id }));
    expect(new TextEncoder().encode(squeezed.text).length).toBeLessThanOrEqual(TASK_DIGEST_MAX_BYTES);
    expect(squeezed.json).toMatchObject({
      ok: true,
      current_route: { provider_device_id: 'mac-studio', source_kind: 'device' },
    });
    expect(squeezed.json).not.toHaveProperty('last_route_change');
    expect(squeezed.json.current_route).not.toHaveProperty('provider_device_name');
    expect(tight.current_route?.provider_device_name).toBe('Mac Studio');
  });

  it('preserves bounded current_action_summary and sheds it cleanly under extreme budget pressure', async () => {
    const withAction: TaskDigestWire = {
      ...digest,
      title: '跑测试',
      current_action_summary: '正在运行工具'.repeat(40),
      last_user_ask: '跑全量单测',
      last_assistant_line: '正在执行',
      pending_question: null,
      error: null,
      pr_status: null,
    };
    const normal = boundTaskDigest(withAction);
    expect(normal.current_action_summary).toBeDefined();
    expect(Array.from(String(normal.current_action_summary)).length).toBeLessThanOrEqual(120);

    const squeezed = boundTaskDigest({
      ...withAction,
      current_route: { ...withAction.current_route!, model: 'm'.repeat(1450) },
    });
    expect(new TextEncoder().encode(JSON.stringify({ ok: true, ...squeezed })).length).toBeLessThanOrEqual(TASK_DIGEST_MAX_BYTES);
    expect(squeezed).not.toHaveProperty('current_action_summary');
  });
});
