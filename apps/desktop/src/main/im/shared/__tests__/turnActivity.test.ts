import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markdownToTelegramHtml } from '@cindy/im';
import { setMainLocale } from '../../../i18n.desktop';

import {
  applyPlanTerminalSnapshot,
  applyStatusTokenRate,
  applyToolResultToActivity,
  buildActivityRecord,
  buildPlanSnapshot,
  clearRunningIndicators,
  createTurnActivity,
  formatThinkingStep,
  formatToolStep,
  markActivityWriting,
  MAX_RECORD_STEPS,
  MAX_VISIBLE_PLAN_ITEMS,
  MAX_VISIBLE_STEPS,
  pushThinkingStep,
  pushToolStep,
  renderActivity,
  seedActivityPlanHistory,
  setActivityNotice,
  setActivityTokenRate,
  setInteractionNotice,
} from '../turnActivity';


beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

describe('formatToolStep — shared friendly wording', () => {
  it('humanizes files, searches, commands and Codex file changes', () => {
    expect(formatToolStep('Read', { file_path: '/a/b/slackRelay.ts' })).toBe(
      '读取 slackRelay.ts',
    );
    expect(formatToolStep('Grep', { pattern: 'recordRoute' })).toBe('搜索 recordRoute');
    expect(formatToolStep('exec', {
      command: 'pnpm test',
      commandActions: [{ type: 'unknown' }],
    })).toBe('运行测试');
    expect(formatToolStep('file_change', {
      changes: [{ path: '/repo/src/app.ts', kind: { type: 'update' }, diff: '-a\n+b' }],
    })).toBe('编辑 app.ts');
  });

  it('keeps only the friendly title in the compact row', () => {
    expect(formatToolStep('Bash', {
      command: 'rg -n useMemo src',
      description: '搜索 useMemo 的使用位置',
    })).toBe('搜索 useMemo 的使用位置');
    expect(formatToolStep('mcp__lizi_feishu__read_by_url', {})).toBe(
      '调用 lizi_feishu · read by url',
    );
  });
});

describe('thinking activity', () => {
  it('removes paired markdown markers for Slack and collapses whitespace', () => {
    expect(formatThinkingStep('**检查实现**\n\n读取 `app.ts`')).toBe('检查实现 读取 app.ts');
    expect(formatThinkingStep('**正在检查')).toBe('正在检查');
  });

  it('updates one row across deltas/final instead of adding raw stream rows', () => {
    const activity = createTurnActivity(0);
    expect(pushThinkingStep(activity, {
      stage: 'start',
      blockId: 'thinking-1',
      startedAt: 0,
    })).toBe(false);
    pushThinkingStep(activity, { stage: 'delta', blockId: 'thinking-1', text: '**检查' });
    pushThinkingStep(activity, { stage: 'delta', blockId: 'thinking-1', text: '实现**' });
    pushThinkingStep(activity, {
      stage: 'final',
      blockId: 'thinking-1',
      text: '**检查实现**',
    });

    expect(activity.totalSteps).toBe(1);
    expect(activity.recentSteps).toEqual([
      { key: 'thinking:thinking-1', kind: 'thinking', label: '检查实现' },
    ]);
  });

  it('does not expose redacted thinking', () => {
    const activity = createTurnActivity(0);
    expect(pushThinkingStep(activity, { stage: 'redacted', blockId: 'secret' })).toBe(false);
    expect(activity.totalSteps).toBe(0);
  });
});

describe('rolling window and replay de-duplication', () => {
  it('keeps the latest five unique activities while retaining the total', () => {
    const activity = createTurnActivity(0);
    for (let index = 1; index <= MAX_VISIBLE_STEPS + 3; index += 1) {
      pushToolStep(activity, 'Grep', { pattern: `p${index}` }, `tool-${index}`);
    }
    expect(activity.totalSteps).toBe(MAX_VISIBLE_STEPS + 3);
    expect(activity.recentSteps).toHaveLength(MAX_VISIBLE_STEPS);
    expect(activity.recentSteps[0]?.label).toBe('搜索 p4');
    expect(activity.recentSteps.at(-1)?.label).toBe(`搜索 p${MAX_VISIBLE_STEPS + 3}`);
  });

  it('ignores a repeated tool_use id even after its row rolled out', () => {
    const activity = createTurnActivity(0);
    pushToolStep(activity, 'Read', { file_path: '/repo/a.ts' }, 'read-a');
    for (let index = 0; index < MAX_VISIBLE_STEPS; index += 1) {
      pushToolStep(activity, 'Grep', { pattern: `p${index}` }, `grep-${index}`);
    }
    markActivityWriting(activity);
    expect(pushToolStep(activity, 'Read', { file_path: '/repo/a.ts' }, 'read-a')).toBe(false);
    expect(activity.totalSteps).toBe(MAX_VISIBLE_STEPS + 1);
    expect(activity.recentSteps.some((step) => step.label === '读取 a.ts')).toBe(false);
    expect(activity.writing).toBe(true);
  });

  it('keeps writing active when a replayed thought has already rolled out', () => {
    const activity = createTurnActivity(0);
    pushThinkingStep(activity, { stage: 'delta', blockId: 'old-thought', text: '先检查状态' });
    for (let index = 0; index < MAX_VISIBLE_STEPS; index += 1) {
      pushToolStep(activity, 'Grep', { pattern: `p${index}` }, `grep-${index}`);
    }
    markActivityWriting(activity);

    expect(pushThinkingStep(activity, {
      stage: 'final',
      blockId: 'old-thought',
      text: '先检查状态，再继续处理',
    })).toBe(false);
    expect(activity.writing).toBe(true);
    expect(activity.recentSteps.some((step) => step.kind === 'thinking')).toBe(false);
  });

  it('等交互那一行不被正常进展事件清掉(与瞬态 notice 的关键区别)', () => {
    const activity = createTurnActivity(0);
    expect(setInteractionNotice(activity, '等待授权 · 需要你确认')).toBe(true);
    setActivityNotice(activity, '模型服务繁忙，正在自动重试（1/4）…');

    pushThinkingStep(activity, { stage: 'final', blockId: 't1', text: '再查一处引用' });
    pushToolStep(activity, 'Read', { file_path: '/x/bg.ts' }, 'bg-1');
    markActivityWriting(activity);
    expect(activity.notice).toBeNull();
    expect(activity.interactionNotice).toBe('等待授权 · 需要你确认');
    expect(renderActivity(activity, 3_000)).toContain('> ⏳ 等待授权 · 需要你确认');

    expect(setInteractionNotice(activity, '等待授权 · 需要你确认')).toBe(false);
    expect(setInteractionNotice(activity, null)).toBe(true);
    expect(renderActivity(activity, 3_000)).not.toContain('等待授权');
  });

  it('keeps replay bookkeeping out of the serializable card state', () => {
    const activity = createTurnActivity(0);
    pushThinkingStep(activity, { stage: 'final', blockId: 't1', text: '检查状态' });
    pushToolStep(activity, 'Read', { file_path: '/repo/a.ts' }, 'read-a');

    expect(Object.keys(activity).sort()).toEqual([
      'interactionNotice',
      'notice',
      'plan',
      'recentSteps',
      'startedAt',
      'tokenRate',
      'totalSteps',
      'writing',
    ]);
    expect(JSON.parse(JSON.stringify(activity))).toEqual(activity);
  });
});

describe('buildActivityRecord — reviewable record after completion', () => {
  it('lists every step in order, including rows that rolled out of the running preview', () => {
    const activity = createTurnActivity(0);
    pushThinkingStep(activity, { stage: 'final', blockId: 't1', text: '**先看**入口' });
    for (let index = 1; index <= MAX_VISIBLE_STEPS + 1; index += 1) {
      pushToolStep(activity, 'Grep', { pattern: `p${index}` }, `tool-${index}`);
    }
    setActivityNotice(activity, '上游过载, 正在自动重试');
    setActivityTokenRate(activity, 120);

    expect(buildActivityRecord(activity, 83_000)).toEqual({
      title: `过程记录 · ${MAX_VISIBLE_STEPS + 2} 项 · 1m23s`,
      lines: [
        '✓ ✦ 先看入口',
        ...Array.from({ length: MAX_VISIBLE_STEPS + 1 }, (_, index) => `✓ 搜索 p${index + 1}`),
      ],
    });
  });

  it('counts the earliest steps instead of listing them once the record is full', () => {
    const activity = createTurnActivity(0);
    for (let index = 1; index <= MAX_RECORD_STEPS + 3; index += 1) {
      pushToolStep(activity, 'Grep', { pattern: `p${index}` }, `tool-${index}`);
    }
    const record = buildActivityRecord(activity, 1_000);
    expect(record?.title).toBe(`过程记录 · ${MAX_RECORD_STEPS + 3} 项 · 1s`);
    expect(record?.lines).toHaveLength(MAX_RECORD_STEPS + 1);
    expect(record?.lines[0]).toBe('… 更早的 3 项未列出');
    expect(record?.lines[1]).toBe('✓ 搜索 p4');
    expect(record?.lines.at(-1)).toBe(`✓ 搜索 p${MAX_RECORD_STEPS + 3}`);
  });

  it('has no record for a text-only quick answer', () => {
    const activity = createTurnActivity(0);
    markActivityWriting(activity);
    expect(buildActivityRecord(activity, 5_000)).toBeNull();
  });
});

describe('renderActivity', () => {
  it('renders the current activity without a redundant writing row', () => {
    const activity = createTurnActivity(0);
    pushThinkingStep(activity, { stage: 'final', blockId: 't1', text: '确认调用链' });
    pushToolStep(activity, 'Read', { file_path: '/x/relay.ts' }, 'read-1');
    expect(renderActivity(activity, 42_000).split('\n')).toEqual([
      '⚙️ 工作中 · 2 项 · 42s',
      '> ✓ ✦ 确认调用链',
      '> ▸ 读取 relay.ts',
    ]);

    markActivityWriting(activity);
    const writingView = renderActivity(activity, 90_000);
    expect(writingView).toContain('⚙️ 工作中 · 2 项 · 1m30s');
    expect(writingView).toContain('> ✓ 读取 relay.ts');
    expect(writingView).not.toContain('正在书写回复');

    pushToolStep(activity, 'Bash', { command: 'pnpm test' }, 'test-1');
    expect(renderActivity(activity, 91_000)).toContain('> ▸ 运行测试');
  });

  it('appends the rounded tok/s to the header only when a reading exists', () => {
    const activity = createTurnActivity(0);
    pushToolStep(activity, 'Read', { file_path: '/x/relay.ts' }, 'read-1');
    expect(renderActivity(activity, 5_000).split('\n')[0]).toBe('⚙️ 工作中 · 1 项 · 5s');

    expect(setActivityTokenRate(activity, 116.4)).toBe(true);
    expect(setActivityTokenRate(activity, 116.2)).toBe(false);
    expect(renderActivity(activity, 5_000).split('\n')[0]).toBe(
      '⚙️ 工作中 · 1 项 · 5s · 116 tok/s',
    );

    for (const missing of [null, 0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      setActivityTokenRate(activity, 50);
      expect(setActivityTokenRate(activity, missing)).toBe(true);
      expect(renderActivity(activity, 5_000)).not.toContain('tok/s');
    }
  });

  it('reads tok/s from status data and clears running indicators at closure', () => {
    const activity = createTurnActivity(0);
    pushToolStep(activity, 'Read', { file_path: '/x/relay.ts' }, 'read-1');
    const speed = { rate: 54.6, average: 50, tokens: 200, elapsedMs: 4_000, streaming: true };

    const measurement = { average: 42, latest: { rate: 42, atMs: 5000, kind: 'request', measuredAt: Date.now() } };
    applyStatusTokenRate(activity, { tokenSpeed: { ...speed, measurement } });
    expect(activity.tokenRate).toBe(42);
    applyStatusTokenRate(activity, { tokenSpeed: { ...speed, measurement: { latest: null, average: null } } });
    expect(activity.tokenRate).toBeNull();
    expect(applyStatusTokenRate(activity, { tokenSpeed: speed })).toBe(true);
    expect(activity.tokenRate).toBe(55);
    expect(applyStatusTokenRate(activity, {})).toBe(false);
    expect(applyStatusTokenRate(activity, { tokenSpeed: { ...speed, rate: 0 } })).toBe(false);
    expect(applyStatusTokenRate(activity, null)).toBe(false);
    expect(activity.tokenRate).toBe(55);
    expect(applyStatusTokenRate(activity, { generationReliable: false, tokenSpeed: speed })).toBe(true);
    expect(activity.tokenRate).toBeNull();

    applyStatusTokenRate(activity, { tokenSpeed: speed });
    setActivityNotice(activity, '模型服务繁忙，正在自动重试（1/4）…');
    clearRunningIndicators(activity);
    expect(activity.notice).toBeNull();
    expect(activity.tokenRate).toBeNull();
    expect(activity.totalSteps).toBe(1);
  });

  it('emits no chrome for a text-only quick answer', () => {
    const activity = createTurnActivity(0);
    markActivityWriting(activity);
    expect(renderActivity(activity, 1_000)).toBe('');
  });
});

describe('activity notice — 自动重试期间的单行状态', () => {
  it('零工作项时也渲染, 且省掉没有信息量的「0 项」', () => {
    const activity = createTurnActivity(0);
    expect(renderActivity(activity, 8_000)).toBe('');

    expect(setActivityNotice(activity, '模型服务繁忙，正在自动重试（2/4）…')).toBe(true);
    expect(renderActivity(activity, 8_000).split('\n')).toEqual([
      '⚙️ 工作中 · 8s',
      '> ⏳ 模型服务繁忙，正在自动重试（2/4）…',
    ]);
  });

  it('不占 step 槽位, 挂在已有步骤之后, 并让最后一步收成已完成', () => {
    const activity = createTurnActivity(0);
    pushToolStep(activity, 'Read', { file_path: '/x/relay.ts' }, 'read-1');
    setActivityNotice(activity, '模型服务繁忙，正在自动重试（1/4）…');

    expect(activity.totalSteps).toBe(1);
    expect(renderActivity(activity, 5_000).split('\n')).toEqual([
      '⚙️ 工作中 · 1 项 · 5s',
      '> ✓ 读取 relay.ts',
      '> ⏳ 模型服务繁忙，正在自动重试（1/4）…',
    ]);
  });

  it('重复内容不算变化(不浪费渠道 update 配额)', () => {
    const activity = createTurnActivity(0);
    expect(setActivityNotice(activity, '模型服务繁忙，正在自动重试（1/4）…')).toBe(true);
    expect(setActivityNotice(activity, '模型服务繁忙，正在自动重试（1/4）…')).toBe(false);
    expect(setActivityNotice(activity, '模型服务繁忙，正在自动重试（2/4）…')).toBe(true);
    expect(setActivityNotice(activity, null)).toBe(true);
    expect(activity.notice).toBeNull();
    expect(setActivityNotice(activity, '   ')).toBe(false);
  });

  it('清掉状态行后渲染里不再残留它(终态收口依赖这条)', () => {
    const activity = createTurnActivity(0);
    pushToolStep(activity, 'Read', { file_path: '/x/relay.ts' }, 'read-1');
    setActivityNotice(activity, '模型服务繁忙，正在自动重试（4/4）…');
    expect(renderActivity(activity, 5_000)).toContain('正在自动重试');

    setActivityNotice(activity, null);
    const finalView = renderActivity(activity, 5_000);
    expect(finalView).not.toContain('正在自动重试');
    expect(finalView).toContain('读取 relay.ts');
  });

  it('任何真实进展都清掉过期状态行', () => {
    const withTool = createTurnActivity(0);
    setActivityNotice(withTool, '模型服务繁忙，正在自动重试（1/4）…');
    pushToolStep(withTool, 'Grep', { pattern: 'x' }, 'grep-1');
    expect(withTool.notice).toBeNull();

    const withThinking = createTurnActivity(0);
    setActivityNotice(withThinking, '模型服务繁忙，正在自动重试（1/4）…');
    pushThinkingStep(withThinking, { stage: 'final', blockId: 't1', text: '继续检查' });
    expect(withThinking.notice).toBeNull();

    const withText = createTurnActivity(0);
    setActivityNotice(withText, '模型服务繁忙，正在自动重试（1/4）…');
    markActivityWriting(withText);
    expect(withText.notice).toBeNull();
    expect(renderActivity(withText, 1_000)).toBe('');
  });
});

describe('activity copy follows the UI language', () => {
  beforeEach(() => setMainLocale('en'));

  it('uses English plural forms for the step count', () => {
    const one = createTurnActivity(0);
    pushToolStep(one, 'Read', { file_path: '/repo/a.ts' }, 'a');
    expect(renderActivity(one, 2_000).split('\n')[0]).toMatch(/^⚙️ Working · 1 step · /);
    const two = createTurnActivity(0);
    pushToolStep(two, 'Read', { file_path: '/repo/a.ts' }, 'a');
    pushToolStep(two, 'Read', { file_path: '/repo/b.ts' }, 'b');
    expect(renderActivity(two, 2_000).split('\n')[0]).toMatch(/^⚙️ Working · 2 steps · /);
    expect(buildActivityRecord(two, 2_000)?.title).toMatch(/^Activity log · 2 steps · /);
  });
});

describe('task plan progress — distinct styling & full multi-engine lifecycle', () => {
  it('tracks repeated update_plan snapshots sharing one toolUseId without polluting rolling tool steps', () => {
    const activity = createTurnActivity(0);
    expect(
      pushToolStep(
        activity,
        'update_plan',
        {
          plan: [
            { step: '拉取 PerfLab 套件', status: 'completed' },
            { step: '运行逐户烘焙核对', status: 'in_progress' },
            { step: '归档快照与真机方案', status: 'pending' },
          ],
        },
        'plan:turn-1',
      ),
    ).toBe(true);
    expect(activity.totalSteps).toBe(0);
    expect(activity.recentSteps).toEqual([]);
    expect(activity.plan).toEqual([
      { content: '拉取 PerfLab 套件', status: 'completed' },
      { content: '运行逐户烘焙核对', status: 'in_progress' },
      { content: '归档快照与真机方案', status: 'pending' },
    ]);

    expect(
      pushToolStep(
        activity,
        'update_plan',
        {
          plan: [
            { step: '拉取 PerfLab 套件', status: 'completed' },
            { step: '运行逐户烘焙核对', status: 'completed' },
            { step: '归档快照与真机方案', status: 'in_progress' },
          ],
        },
        'plan:turn-1',
      ),
    ).toBe(true);
    expect(buildPlanSnapshot(activity)?.title).toBe('2/3 · 归档快照与真机方案');
  });

  it('renders plan progress distinctly from rolling blockquote activity with a divider, and supports omitting text plan for rich cards', () => {
    const activity = createTurnActivity(0);
    pushToolStep(
      activity,
      'TodoWrite',
      {
        todos: [
          { content: '拉取 PerfLab 套件', status: 'completed' },
          { content: '检查 *snapshot* **diff**', status: 'in_progress' },
          { content: '归档真机方案', status: 'pending' },
        ],
      },
      'todo-1',
    );

    const planOnly = renderActivity(activity, 5_000);
    expect(planOnly.split('\n')).toEqual([
      '**1/3 · 检查 ∗snapshot∗ ∗∗diff∗∗**',
      '☑ 拉取 PerfLab 套件',
      '◉ **检查 ∗snapshot∗ ∗∗diff∗∗**',
      '○ 归档真机方案',
    ]);
    expect(planOnly).not.toContain('⚙️ 工作中');
    expect(renderActivity(activity, 5_000, { includePlan: false })).toBe('');

    pushToolStep(activity, 'Read', { file_path: '/repo/snapshot.json' }, 'read-1');
    const combined = renderActivity(activity, 12_000);
    expect(combined.split('\n')).toEqual([
      '**1/3 · 检查 ∗snapshot∗ ∗∗diff∗∗**',
      '☑ 拉取 PerfLab 套件',
      '◉ **检查 ∗snapshot∗ ∗∗diff∗∗**',
      '○ 归档真机方案',
      '',
      '---',
      '⚙️ 工作中 · 1 项 · 12s',
      '> ▸ 读取 snapshot.json',
    ]);
    expect(renderActivity(activity, 12_000, { includePlan: false }).split('\n')).toEqual([
      '⚙️ 工作中 · 1 项 · 12s',
      '> ▸ 读取 snapshot.json',
    ]);
  });

  it('keeps Telegram bold rendering intact when plan items include inline code, unpaired backticks, or code fences', () => {
    const activity = createTurnActivity(0);
    pushToolStep(
      activity,
      'TodoWrite',
      {
        todos: [
          { content: '处理 ```fence``` 与 `unpaired', status: 'completed' },
          { content: '运行 `pnpm test` 并核对 **diff**', status: 'in_progress' },
          { content: '清理 `tmp` 缓存', status: 'pending' },
        ],
      },
      'todo-md',
    );
    const md = renderActivity(activity, 3_000);
    expect(md).not.toContain('```');
    const { html } = markdownToTelegramHtml(md);
    expect(html).toContain('<b>1/3 · 运行 \'pnpm test\' 并核对 ∗∗diff∗∗</b>');
    expect(html).toContain('◉ <b>运行 \'pnpm test\' 并核对 ∗∗diff∗∗</b>');
    expect(html).not.toContain('**');
  });

  it('windows long plans around the active item with localized omission hints', () => {
    const activity = createTurnActivity(0);
    const total = MAX_VISIBLE_PLAN_ITEMS + 4;
    const plan = Array.from({ length: total }, (_, index) => ({
      step: `步骤 ${index + 1}`,
      status: index < 5 ? 'completed' : index === 5 ? 'in_progress' : 'pending',
    }));
    pushToolStep(activity, 'update_plan', { plan }, 'plan:long');

    const snapshot = buildPlanSnapshot(activity);
    expect(snapshot?.title).toBe(`5/${total} · 步骤 6`);
    expect(snapshot?.items).toHaveLength(MAX_VISIBLE_PLAN_ITEMS);
    expect(snapshot?.omittedBefore).toBe(3);
    expect(snapshot?.omittedBeforeLabel).toBe('… 前面还有 3 项');
    expect(snapshot?.omittedAfter).toBe(1);
    expect(snapshot?.omittedAfterLabel).toBe('… 后面还有 1 项');
    expect(snapshot?.items[0]?.content).toBe('步骤 4');
    expect(snapshot?.items.at(-1)?.content).toBe('步骤 11');
  });

  it('names the first pending step in the header when no item is in progress', () => {
    const activity = createTurnActivity(0);
    pushToolStep(
      activity,
      'update_plan',
      {
        plan: [
          { step: '已完成步骤', status: 'completed' },
          { step: '下一条待执行', status: 'pending' },
          { step: '更后面的步骤', status: 'pending' },
        ],
      },
      'plan:no-active',
    );

    const snapshot = buildPlanSnapshot(activity);
    expect(snapshot?.title).toBe('1/3 · 下一条待执行');
    expect(snapshot?.items[0]?.content).toBe('已完成步骤');
  });

  it('attaches the plan to buildActivityRecord both with and without regular tool steps', () => {
    const planOnly = createTurnActivity(0);
    pushToolStep(
      planOnly,
      'update_plan',
      { plan: [{ step: '检查环境', status: 'in_progress' }] },
      'plan:p1',
    );
    applyPlanTerminalSnapshot(planOnly, [{ step: '检查环境', status: 'completed' }]);
    expect(buildActivityRecord(planOnly, 9_000)).toEqual({
      title: '过程记录 · 1/1 · 9s',
      lines: [],
      plan: {
        title: '1/1 · 检查环境',
        items: [{ content: '检查环境', status: 'completed' }],
      },
    });

    const mixed = createTurnActivity(0);
    seedActivityPlanHistory(mixed, [
      { role: 'user', clientId: 'u1', content: 'start' },
      { role: 'tool_use', clientId: 'c1', toolName: 'TaskCreate', toolUseId: 'tc-1', toolInput: { subject: '步骤一' } },
      { role: 'tool_result', clientId: 'r1', toolUseId: 'tc-1', content: { toolUseId: 'tc-1', result: 'Task #1 created successfully: 步骤一' } },
      { role: 'tool_use', clientId: 'c2', toolName: 'TaskCreate', toolUseId: 'tc-2', toolInput: { subject: '步骤二' } },
      { role: 'tool_result', clientId: 'r2', toolUseId: 'tc-2', content: { toolUseId: 'tc-2', result: 'Task #2 created successfully: 步骤二' } },
    ]);
    pushToolStep(mixed, 'TaskUpdate', { taskId: '1', status: 'completed' }, 'tu-1');
    applyToolResultToActivity(mixed, 'tu-1', 'Updated task #1');
    pushToolStep(mixed, 'Read', { file_path: '/repo/a.ts' }, 'read-1');

    const record = buildActivityRecord(mixed, 15_000);
    expect(record?.title).toBe('过程记录 · 1/2 · 1 项 · 15s');
    expect(record?.lines).toEqual(['✓ 读取 a.ts']);
    expect(record?.plan?.items).toEqual([
      { content: '步骤一', status: 'completed' },
      { content: '步骤二', status: 'pending' },
    ]);
  });
});
