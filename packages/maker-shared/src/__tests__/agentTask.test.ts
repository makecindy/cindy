import { describe, expect, it } from 'vitest';
import {
  applyAgentTaskUpdateEvent,
  backgroundBashResultIndicatesRunning,
  buildAgentTaskCardModel,
  buildSubagentRunStatusIndex,
  deriveAgentTaskStatus,
  findAgentTaskUpdate,
  isAgentTaskToolName,
  isRemoteSubagentControlUpdateRequired,
  isClaudeSubagentToolName,
  isSubagentResultError,
  isSubagentSpawnToolName,
  lookupSubagentRunStatus,
  MAPPED_REMOTE_TRANSIENT_ERROR_MARKERS,
  mergeAgentTaskUpdate,
  PI_SUBAGENT_TOOL_NAME,
  normalizeAgentTaskUpdate,
  normalizeWorkflowProgressEntries,
  remoteSubagentStopFailureKind,
  subagentSpawnResultIndicatesRunning,
  type AgentTaskUpdate,
  type WorkflowProgressEntry,
} from '../agentTask.js';

const NOW = '2026-06-24T00:00:00.000Z';

describe('remote Pi Subagent control compatibility', () => {
  it('offers an update only for an absent remote channel', () => {
    for (const error of [
      { code: 'CHANNEL_NOT_ALLOWED' },
      { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' },
      new Error("Error invoking remote method 'device-link:invoke': Error: [CHANNEL_NOT_ALLOWED] channel 'maker:pi-subagent:control' not allowed remotely"),
    ]) expect(isRemoteSubagentControlUpdateRequired(error)).toBe(true);
    for (const error of [
      { code: 'UNSUPPORTED_CAPABILITY', message: '[CHANNEL_NOT_ALLOWED] misleading text' },
      { code: 'IPC_ERROR', message: '[UNSUPPORTED_CAPABILITY] PI Subagent control requires an active run' },
      new Error('failed: CHANNEL_NOT_ALLOWED'),
    ]) expect(isRemoteSubagentControlUpdateRequired(error)).toBe(false);
  });

  it('classifies a failed stop for both desktop and mobile without treating capability refusal as an update', () => {
    expect(remoteSubagentStopFailureKind({ code: 'CHANNEL_NOT_ALLOWED' })).toBe('unsupported');
    expect(remoteSubagentStopFailureKind({ code: 'DEVICE_OFFLINE', message: 'offline' })).toBe('unreachable');
    expect(remoteSubagentStopFailureKind(new Error('[DEVICE_LINK_BUSY] queue full'))).toBe('unreachable');
    expect(MAPPED_REMOTE_TRANSIENT_ERROR_MARKERS).toContain('DEVICE_LINK_BUSY');
    expect(remoteSubagentStopFailureKind(
      new Error("Error invoking remote method 'device-link:invoke': Error: CINDY_APP_UPGRADING"),
    )).toBe('unreachable');
    expect(remoteSubagentStopFailureKind(new Error('CINDY_UPSTREAM_DISCONNECTED'))).toBe('unreachable');
    expect(remoteSubagentStopFailureKind({ code: 'UNSUPPORTED_CAPABILITY' })).toBeNull();
  });

  it.each(['INVOKE_TIMEOUT', 'BACKPRESSURE', 'LINK_NOT_OPEN', 'PEER_RESET'])(
    'classifies raw %s as unreachable only when it is the error code',
    (code) => {
      expect(remoteSubagentStopFailureKind({ code })).toBe('unreachable');
      expect(remoteSubagentStopFailureKind(new Error(`[${code}] transport error`))).toBeNull();
    },
  );
});

const CLAUDE_2_1_280_ASYNC_RECEIPT = [
  'Async agent launched successfully. (This tool result is internal metadata — never quote or paste any part of it, including the agentId below, into a user-facing reply.)',
  "agentId: aedc178c75c770875 (internal ID - do not mention to user. Use SendMessage with to: 'aedc178c75c770875', summary: '<5-10 word recap>' to continue this agent.)",
  'The agent is working in the background. You will be notified automatically when it completes. You know nothing about its results until that notification arrives — do not report, assume, or predict them; continue other work or respond to the user in the meantime.',
  "Do not duplicate this agent's work — avoid working with the same files or topics it is using.",
  'output_file: /private/tmp/claude-501/project/session/tasks/aedc178c75c770875.output',
  'Do NOT Read or tail this file via the shell tool — it is the full subagent JSONL transcript and reading it will overflow your context. If the user asks for progress, say the agent is still running; you\'ll get a completion notification.',
].join('\n');

describe('isAgentTaskToolName', () => {
  it('matches spawn tools and nothing else', () => {
    expect(isAgentTaskToolName('Task')).toBe(true);
    expect(isAgentTaskToolName('Agent')).toBe(true);
    expect(isAgentTaskToolName('collab:spawn')).toBe(true);
    expect(isAgentTaskToolName('collab:spawnAgent')).toBe(true);
    expect(isAgentTaskToolName('Read')).toBe(false);
    expect(isAgentTaskToolName('TodoWrite')).toBe(false);
    expect(isAgentTaskToolName('')).toBe(false);
  });

  it('matches the PI subagent tool so its card renders like Claude / Codex', () => {
    expect(isAgentTaskToolName(PI_SUBAGENT_TOOL_NAME)).toBe(true);
    expect(isAgentTaskToolName('subagent')).toBe(true);
    expect(PI_SUBAGENT_TOOL_NAME).toBe('subagent');
    expect(isAgentTaskToolName('Subagent')).toBe(false);
    expect(isAgentTaskToolName('subagents')).toBe(false);
    expect(isAgentTaskToolName('sub-agent')).toBe(false);
  });
});

describe('isSubagentSpawnToolName', () => {
  it('separates real launches from Codex control calls', () => {
    for (const name of ['Task', 'Agent', 'subagent', 'collab:spawn', 'collab:spawnAgent', 'collab:spawn_agent']) {
      expect(isSubagentSpawnToolName(name)).toBe(true);
    }
    for (const name of ['collab:wait', 'collab:sendInput', 'collab:resumeAgent', 'collab:closeAgent']) {
      expect(isSubagentSpawnToolName(name)).toBe(false);
      expect(isAgentTaskToolName(name)).toBe(false);
    }
  });
});

describe('subagentSpawnResultIndicatesRunning', () => {
  it('fails closed when a tool result is missing', () => {
    expect(subagentSpawnResultIndicatesRunning('Agent', undefined)).toBe(false);
    expect(subagentSpawnResultIndicatesRunning('Task', null)).toBe(false);
    expect(subagentSpawnResultIndicatesRunning('collab:spawnAgent', undefined)).toBe(false);
    expect(subagentSpawnResultIndicatesRunning('subagent', undefined)).toBe(false);
  });

  it('recognises the Claude Code 2.1.280 async launch receipt', () => {
    expect(subagentSpawnResultIndicatesRunning('Agent', CLAUDE_2_1_280_ASYNC_RECEIPT)).toBe(true);
    expect(subagentSpawnResultIndicatesRunning('Task', CLAUDE_2_1_280_ASYNC_RECEIPT)).toBe(true);
  });

  it('does not treat a final Agent answer that quotes the receipt opener as a launch', () => {
    expect(subagentSpawnResultIndicatesRunning(
      'Agent',
      'Async agent launched successfully. That is what the log said; the fix is done.',
    )).toBe(false);
  });

  it('recognises the durable PI launch receipt', () => {
    expect(subagentSpawnResultIndicatesRunning(
      'subagent',
      'Cindy subagent launched. The agent is working in the background.',
    )).toBe(true);
  });
});

describe('normalizeAgentTaskUpdate', () => {
  it('returns null without a taskId or parentToolUseId', () => {
    expect(normalizeAgentTaskUpdate(null)).toBeNull();
    expect(normalizeAgentTaskUpdate({})).toBeNull();
    expect(normalizeAgentTaskUpdate({ status: 'running' })).toBeNull();
  });

  it('defaults status to running and infers provider from source', () => {
    const update = normalizeAgentTaskUpdate({ taskId: 't1', status: 'weird' }, 'codex');
    expect(update).toMatchObject({ taskId: 't1', status: 'running', provider: 'codex' });
    expect(normalizeAgentTaskUpdate({ taskId: 't2' }, 'pi'))
      .toMatchObject({ taskId: 't2', provider: 'pi' });
  });

  it('keeps an explicit provider over the source hint and shapes usage', () => {
    const update = normalizeAgentTaskUpdate(
      { taskId: 't1', provider: 'claude-code', status: 'completed', usage: { totalTokens: 50, junk: 'x' } },
      'codex',
    );
    expect(update?.provider).toBe('claude-code');
    expect(update?.usage).toEqual({ totalTokens: 50 });
  });

  it('falls back taskId to parentToolUseId when only the latter is present', () => {
    const update = normalizeAgentTaskUpdate({ parentToolUseId: 'tu-9', status: 'failed' });
    expect(update).toMatchObject({ taskId: 'tu-9', parentToolUseId: 'tu-9', status: 'failed' });
  });

  it('normalizes, bounds, and merges recentActivities and lastToolSummary cleanly', () => {
    const rawActivities = Array.from({ length: 10 }, (_, idx) => ({
      id: `item-${idx}`,
      toolName: 'exec',
      detail: `cmd-${idx}-${'x'.repeat(200)}`,
      status: idx === 9 ? 'failed' : 'completed',
      ...(idx === 9 ? { error: `err-${'y'.repeat(200)}` } : {}),
    }));
    const first = normalizeAgentTaskUpdate(
      {
        taskId: 'codex-1',
        status: 'running',
        lastToolName: 'exec',
        lastToolSummary: `pnpm test ${'z'.repeat(200)}`,
        recentActivities: [
          { id: '', toolName: 'exec', status: 'running' },
          { id: 'bad-status', toolName: 'exec', status: 'unknown' },
          ...rawActivities,
        ],
      },
      'codex',
    )!;
    expect(first.recentActivities).toHaveLength(6);
    expect(first.recentActivities?.[0].id).toBe('item-0');
    expect(first.recentActivities?.[0].detail?.length).toBeLessThanOrEqual(140);
    expect(first.lastToolSummary?.length).toBeLessThanOrEqual(160);

    const tokenOnly = mergeAgentTaskUpdate(
      first,
      normalizeAgentTaskUpdate({ taskId: 'codex-1', status: 'running', usage: { totalTokens: 900 } }, 'codex')!,
    );
    expect(tokenOnly.lastToolName).toBe('exec');
    expect(tokenOnly.lastToolSummary).toBe(first.lastToolSummary);
    expect(tokenOnly.recentActivities).toEqual(first.recentActivities);

    const nextTool = mergeAgentTaskUpdate(
      tokenOnly,
      normalizeAgentTaskUpdate(
        {
          taskId: 'codex-1',
          status: 'running',
          lastToolName: 'sleep',
          recentActivities: [{ id: 'sleep-1', toolName: 'sleep', status: 'running' }],
        },
        'codex',
      )!,
    );
    expect(nextTool.lastToolName).toBe('sleep');
    expect(nextTool.lastToolSummary).toBeUndefined();
    expect(nextTool.recentActivities).toEqual([{ id: 'sleep-1', toolName: 'sleep', status: 'running' }]);

    const model = buildAgentTaskCardModel({ toolName: 'collab:spawn', update: first });
    expect(model.lastToolSummary).toBe(first.lastToolSummary);
    expect(model.recentActivities).toEqual(first.recentActivities);
  });
});

describe('deriveAgentTaskStatus', () => {
  it('keeps a persisted failed or stopped terminal state when replaying a non-empty result', () => {
    expect(deriveAgentTaskStatus(undefined, 'Error: child failed', {
      persistedStatus: 'failed',
    })).toBe('failed');
    expect(deriveAgentTaskStatus('running', 'Interrupted by user', {
      persistedStatus: 'stopped',
    })).toBe('stopped');
  });

  it('ignores malformed persisted status and preserves the legacy replay fallback', () => {
    expect(deriveAgentTaskStatus(undefined, 'done', {
      persistedStatus: 'cancelled' as never,
    })).toBe('completed');
  });


  it('returns failed when resultIsError is true and result is non-empty', () => {
    expect(deriveAgentTaskStatus(undefined, '<tool_use_error>Auth failed</tool_use_error>', {
      resultIsError: true,
    })).toBe('failed');
  });

  it('returns failed even when updateStatus is running when resultIsError is true', () => {
    expect(deriveAgentTaskStatus('running', '<tool_use_error>timeout</tool_use_error>', {
      resultIsError: true,
    })).toBe('failed');
  });

  it('shared card model projects protocol error results as failed', () => {
    expect(buildAgentTaskCardModel({
      toolName: 'Task',
      result: '<tool_use_error>launch failed</tool_use_error>',
    }).status).toBe('failed');
  });

  it('persisted status wins over resultIsError', () => {
    expect(deriveAgentTaskStatus(undefined, '<tool_use_error>fail</tool_use_error>', {
      resultIsError: true,
      persistedStatus: 'completed',
    })).toBe('completed');
  });

  it('resultIsError is ignored when result is empty', () => {
    expect(deriveAgentTaskStatus(undefined, '', {
      resultIsError: true,
    })).toBe('running');
  });

  it('explicit stopped / failed terminal status survives a paired error result', () => {
    expect(deriveAgentTaskStatus('stopped', '<tool_use_error>Interrupted</tool_use_error>', {
      resultIsError: true,
    })).toBe('stopped');
    expect(deriveAgentTaskStatus('failed', '<tool_use_error>crash</tool_use_error>', {
      resultIsError: true,
    })).toBe('failed');
  });

  it('keeps a live running task running when the durable run is running, whatever the result text', () => {
    expect(deriveAgentTaskStatus('running', 'Some future receipt wording', {
      durableStatus: 'running',
    })).toBe('running');
  });

  it('lets a durable terminal run outrank a stale running update and the result text', () => {
    expect(deriveAgentTaskStatus('running', 'Some future receipt wording', {
      durableStatus: 'failed',
    })).toBe('failed');
    expect(deriveAgentTaskStatus(undefined, 'receipt', { durableStatus: 'stopped' })).toBe('stopped');
  });

  it('does not let a durable running record pin a spinner without a live update', () => {
    expect(deriveAgentTaskStatus(undefined, 'receipt', { durableStatus: 'running' })).toBe('completed');
  });

  it('lets a live terminal update close a durable run that has not caught up yet', () => {
    expect(deriveAgentTaskStatus('completed', 'receipt', { durableStatus: 'running' })).toBe('completed');
  });

  it('keeps the persisted tool-call status above the durable run', () => {
    expect(deriveAgentTaskStatus('running', 'x', {
      persistedStatus: 'completed',
      durableStatus: 'running',
    })).toBe('completed');
  });
});

describe('backgroundBashResultIndicatesRunning', () => {
  it('recognizes only the run_in_background launch receipt', () => {
    expect(backgroundBashResultIndicatesRunning(
      'Bash',
      { command: 'sleep 300', run_in_background: true },
      'Command running in background with ID: job-1.',
    )).toBe(true);
    expect(backgroundBashResultIndicatesRunning(
      'Bash',
      { command: 'echo done', run_in_background: true },
      'done',
    )).toBe(false);
    expect(backgroundBashResultIndicatesRunning(
      'Bash',
      { command: 'sleep 300' },
      'Command running in background with ID: job-1.',
    )).toBe(false);
    expect(backgroundBashResultIndicatesRunning(
      'Task',
      { run_in_background: true },
      'Command running in background with ID: job-1.',
    )).toBe(false);
  });
});

describe('buildSubagentRunStatusIndex / lookupSubagentRunStatus', () => {
  it('indexes a run under its parent tool-use id, logical id and aliases', () => {
    const index = buildSubagentRunStatusIndex([{
      parentToolUseId: 'toolu_1',
      logicalAgentId: 'agent-1',
      identityAliases: ['alias-1'],
      status: 'running',
      updatedAt: 1,
    }]);
    expect(lookupSubagentRunStatus(index, 'toolu_1')).toBe('running');
    expect(lookupSubagentRunStatus(index, undefined, { taskId: 'agent-1' })).toBe('running');
    expect(lookupSubagentRunStatus(index, undefined, { taskId: 'x', parentToolUseId: 'alias-1' }))
      .toBe('running');
    expect(lookupSubagentRunStatus(index, 'toolu_other')).toBeUndefined();
    expect(lookupSubagentRunStatus(undefined, 'toolu_1')).toBeUndefined();
  });

  it('keeps the most recently updated run when two runs share an alias', () => {
    const index = buildSubagentRunStatusIndex([
      { parentToolUseId: 'toolu_1', status: 'running', updatedAt: 20 },
      { parentToolUseId: 'toolu_1', status: 'completed', updatedAt: 10 },
    ]);
    expect(lookupSubagentRunStatus(index, 'toolu_1')).toBe('running');
  });

  it('skips runs with an unknown status', () => {
    const index = buildSubagentRunStatusIndex([{ parentToolUseId: 'toolu_1', status: 'queued' }]);
    expect(index.size).toBe(0);

  });
});

describe('mergeAgentTaskUpdate', () => {
  it('lets newer non-empty fields win but preserves the original createdAt', () => {
    const prev: AgentTaskUpdate = { provider: 'codex', taskId: 't1', status: 'running', title: 'old', createdAt: 'c0' };
    const next: AgentTaskUpdate = { provider: 'codex', taskId: 't1', status: 'completed', summary: 'done', updatedAt: 'u1' };
    expect(mergeAgentTaskUpdate(prev, next)).toMatchObject({
      status: 'completed',
      title: 'old',
      summary: 'done',
      createdAt: 'c0',
      updatedAt: 'u1',
    });
  });

  it('returns next verbatim when there is no prior', () => {
    const next: AgentTaskUpdate = { provider: 'codex', taskId: 't1', status: 'running' };
    expect(mergeAgentTaskUpdate(undefined, next)).toBe(next);
  });

  it('clears a stale model when a live update explicitly sends null', () => {
    const first = applyAgentTaskUpdateEvent(
      undefined,
      { provider: 'codex', taskId: 't1', status: 'running', model: 'codex/gpt-5.5' },
      'codex',
      NOW,
    )!;
    const cleared = applyAgentTaskUpdateEvent(
      first,
      { provider: 'codex', taskId: 't1', status: 'running', model: null },
      'codex',
      '2026-06-24T00:00:01.000Z',
    )!;
    expect(cleared.get('t1')?.model).toBeNull();
  });
});

describe('applyAgentTaskUpdateEvent', () => {
  it('clears a previous ACP summary on resume and retains the cleared value at completion', () => {
    const first = applyAgentTaskUpdateEvent(undefined, { provider: 'acp', taskId: 'child', status: 'completed', summary: 'old' }, 'acp', NOW)!;
    const resumed = applyAgentTaskUpdateEvent(first, { provider: 'acp', taskId: 'child', status: 'running', summary: '' }, 'acp', NOW)!;
    const done = applyAgentTaskUpdateEvent(resumed, { provider: 'acp', taskId: 'child', status: 'completed', summary: '' }, 'acp', NOW)!;
    expect(done.get('child')?.summary).toBe('');
  });

  it('drops the previous ACP summary across all aliases when a resumed child omits its summary', () => {
    const child = { provider: 'acp', taskId: 'child', parentToolUseId: 'spawn' };
    const first = applyAgentTaskUpdateEvent(undefined, { ...child, status: 'completed', summary: 'first' }, 'acp', NOW)!;
    const resumed = applyAgentTaskUpdateEvent(first, { ...child, status: 'running' }, 'acp', NOW)!;
    const ended = applyAgentTaskUpdateEvent(resumed, { ...child, status: 'completed' }, 'acp', NOW)!;
    expect(resumed.get('child')).toMatchObject({ status: 'running', summary: undefined });
    expect(ended.get('spawn')).toMatchObject({ status: 'completed', summary: undefined });
  });

  it('indexes a task under both its taskId and parentToolUseId', () => {
    const map = applyAgentTaskUpdateEvent(undefined, { taskId: 'task-1', parentToolUseId: 'tu-1', status: 'running' }, 'claude-code', NOW);
    expect(map).not.toBeNull();
    expect(map!.get('task-1')).toBe(map!.get('tu-1'));
    expect(map!.get('tu-1')?.createdAt).toBe(NOW);
  });

  it('merges a follow-up update onto the same task across its aliases', () => {
    const first = applyAgentTaskUpdateEvent(undefined, { parentToolUseId: 'tu-1', status: 'running', title: 'Work' }, 'claude-code', NOW)!;
    const second = applyAgentTaskUpdateEvent(first, { taskId: 'task-1', parentToolUseId: 'tu-1', status: 'completed', summary: 'ok' }, 'claude-code', '2026-06-24T00:01:00.000Z')!;
    const merged = second.get('tu-1');
    expect(merged).toMatchObject({ status: 'completed', title: 'Work', summary: 'ok', createdAt: NOW });
    expect(second.get('task-1')).toBe(merged);
  });

  it('returns null for an un-linkable payload', () => {
    expect(applyAgentTaskUpdateEvent(undefined, { status: 'running' }, 'codex', NOW)).toBeNull();
  });
});

describe('normalizeWorkflowProgressEntries', () => {
  it('非数组一律返回 undefined', () => {
    expect(normalizeWorkflowProgressEntries(undefined)).toBeUndefined();
    expect(normalizeWorkflowProgressEntries(null)).toBeUndefined();
    expect(normalizeWorkflowProgressEntries({})).toBeUndefined();
    expect(normalizeWorkflowProgressEntries('workflow_phase')).toBeUndefined();
    expect(normalizeWorkflowProgressEntries(42)).toBeUndefined();
  });

  it('坏条目(非对象 / 缺 type / type 词表外 / index 非有限数)逐条跳过,好条目保留', () => {
    const entries = normalizeWorkflowProgressEntries([
      null,
      'junk',
      { index: 0 },
      { type: 'workflow_step', index: 0 },
      { type: 'workflow_agent' },
      { type: 'workflow_agent', index: Number.NaN },
      { type: 'workflow_agent', index: Number.POSITIVE_INFINITY },
      { type: 'workflow_agent', index: '1' },
      { type: 'workflow_phase', index: 0, title: 'Phase A' },
      { type: 'workflow_agent', index: 1, label: 'worker-a', state: 'progress' },
    ]);
    expect(entries).toEqual([
      { type: 'workflow_phase', index: 0, title: 'Phase A' },
      { type: 'workflow_agent', index: 1, label: 'worker-a', state: 'progress' },
    ]);
  });

  it('超长字符串截到各自上限并以 … 结尾(lastToolSummary 160 / resultPreview 300 / label 200)', () => {
    const entries = normalizeWorkflowProgressEntries([
      {
        type: 'workflow_agent',
        index: 0,
        label: 'L'.repeat(201),
        lastToolSummary: 'S'.repeat(161),
        resultPreview: 'R'.repeat(301),
      },
    ]);
    const entry = entries?.[0];
    expect(entry?.label).toHaveLength(200);
    expect(entry?.label?.endsWith('…')).toBe(true);
    expect(entry?.lastToolSummary).toHaveLength(160);
    expect(entry?.lastToolSummary?.endsWith('…')).toBe(true);
    expect(entry?.resultPreview).toHaveLength(300);
    expect(entry?.resultPreview?.endsWith('…')).toBe(true);
  });

  it('恰好等于上限的字符串原样透传,不加省略号', () => {
    const entries = normalizeWorkflowProgressEntries([
      { type: 'workflow_agent', index: 0, lastToolSummary: 'S'.repeat(160) },
    ]);
    expect(entries?.[0]?.lastToolSummary).toBe('S'.repeat(160));
  });

  it('条目数超过 2000 时丢弃多余(IPC/隧道 payload 体量收口)', () => {
    const raw = Array.from({ length: 2005 }, (_, i) => ({ type: 'workflow_agent', index: i }));
    const entries = normalizeWorkflowProgressEntries(raw);
    expect(entries).toHaveLength(2000);
    expect(entries?.[1999]).toMatchObject({ index: 1999 });
  });

  it('没有任何合法条目时返回 undefined(与节流帧"缺失=沿用旧树"同语义)', () => {
    expect(normalizeWorkflowProgressEntries([])).toBeUndefined();
    expect(normalizeWorkflowProgressEntries([null, { type: 'nope', index: 0 }])).toBeUndefined();
  });

  it('cached 布尔原样透传,非布尔丢弃', () => {
    const entries = normalizeWorkflowProgressEntries([
      { type: 'workflow_agent', index: 0, cached: true },
      { type: 'workflow_agent', index: 1, cached: false },
      { type: 'workflow_agent', index: 2, cached: 'yes' },
    ]);
    expect(entries?.[0]?.cached).toBe(true);
    expect(entries?.[1]?.cached).toBe(false);
    expect(entries && 'cached' in entries[2]).toBe(false);
  });
});

describe('normalizeAgentTaskUpdate · workflowProgress', () => {
  it('合法数组收窄后进入结果', () => {
    const update = normalizeAgentTaskUpdate({
      taskId: 't1',
      status: 'running',
      workflowProgress: [{ type: 'workflow_phase', index: 0, title: 'Phase A' }],
    });
    expect(update?.workflowProgress).toEqual([
      { type: 'workflow_phase', index: 0, title: 'Phase A' },
    ]);
  });

  it('非法(非数组 / 全坏条目)时字段整体缺失,而不是空数组', () => {
    const nonArray = normalizeAgentTaskUpdate({ taskId: 't1', status: 'running', workflowProgress: 'junk' });
    expect(nonArray).not.toBeNull();
    expect(nonArray && 'workflowProgress' in nonArray).toBe(false);
    const allBad = normalizeAgentTaskUpdate({ taskId: 't1', status: 'running', workflowProgress: [null, {}] });
    expect(allBad).not.toBeNull();
    expect(allBad && 'workflowProgress' in allBad).toBe(false);
  });
});

describe('mergeAgentTaskUpdate · workflowProgress keep-last', () => {
  const tree: WorkflowProgressEntry[] = [
    { type: 'workflow_agent', index: 0, label: 'worker-a', state: 'progress' },
  ];

  it('next 不带 workflowProgress(节流帧)时沿用 prev 的树,不清空', () => {
    const prev: AgentTaskUpdate = { provider: 'claude-code', taskId: 't1', status: 'running', workflowProgress: tree };
    const next: AgentTaskUpdate = { provider: 'claude-code', taskId: 't1', status: 'running' };
    expect(mergeAgentTaskUpdate(prev, next).workflowProgress).toBe(tree);
  });

  it('next 带 workflowProgress 时整树覆盖', () => {
    const newer: WorkflowProgressEntry[] = [
      { type: 'workflow_agent', index: 0, label: 'worker-a', state: 'done' },
    ];
    const prev: AgentTaskUpdate = { provider: 'claude-code', taskId: 't1', status: 'running', workflowProgress: tree };
    const next: AgentTaskUpdate = { provider: 'claude-code', taskId: 't1', status: 'running', workflowProgress: newer };
    expect(mergeAgentTaskUpdate(prev, next).workflowProgress).toBe(newer);
  });
});

describe('applyAgentTaskUpdateEvent · workflowProgress 节流帧保留', () => {
  it('第一帧带数组、第二帧不带(CLI 节流)→ map 中该任务仍保留数组', () => {
    const first = applyAgentTaskUpdateEvent(
      undefined,
      {
        taskId: 'wf-1',
        status: 'running',
        taskType: 'local_workflow',
        workflowProgress: [
          { type: 'workflow_phase', index: 0, title: 'Phase A' },
          { type: 'workflow_agent', index: 1, label: 'worker-a', state: 'start' },
        ],
      },
      'claude-code',
      NOW,
    );
    expect(first).not.toBeNull();
    const second = applyAgentTaskUpdateEvent(
      first!,
      { taskId: 'wf-1', status: 'running', lastToolName: 'Bash' },
      'claude-code',
      '2026-06-24T00:01:00.000Z',
    );
    const task = second?.get('wf-1');
    expect(task?.lastToolName).toBe('Bash');
    expect(task?.workflowProgress).toEqual([
      { type: 'workflow_phase', index: 0, title: 'Phase A' },
      { type: 'workflow_agent', index: 1, label: 'worker-a', state: 'start' },
    ]);
  });
});

describe('findAgentTaskUpdate', () => {
  const update: AgentTaskUpdate = { provider: 'codex', taskId: 't1', status: 'running' };
  const map = new Map<string, AgentTaskUpdate>([['tu-1', update], ['client-1', update]]);

  it('prefers toolUseId, then clientId', () => {
    expect(findAgentTaskUpdate(map, 'tu-1', 'client-1')).toBe(update);
    expect(findAgentTaskUpdate(map, 'missing', 'client-1')).toBe(update);
    expect(findAgentTaskUpdate(map, 'missing', 'missing')).toBeUndefined();
    expect(findAgentTaskUpdate(undefined, 'tu-1', 'client-1')).toBeUndefined();
  });
});

describe('buildAgentTaskCardModel', () => {
  it.each(['<tool_use_error>example</tool_use_error>', 'Async agent launched successfully.'])(
    'preserves literal ACP results that match Claude protocol text: %s', (result) => {
      const update = { provider: 'acp', taskId: 'child', status: 'running' } as const;
      expect(buildAgentTaskCardModel({ toolName: 'Task', update, result }))
        .toMatchObject({ provider: 'acp', status: 'completed', summary: result });
    },
  );

  it('does not project a PI subagent protocol-marker work product as failed', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'subagent',
      toolInput: { prompt: 'write the report' },
      result: '<tool_use_error>校验报告：3 处不一致</tool_use_error>',
    });
    expect(model.status).toBe('completed');
    expect(model.provider).toBe('pi');
  });

  it('does not project a Codex collab protocol-marker work product as failed', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'collab:spawn',
      result: '<tool_use_error>errors: none</tool_use_error>',
    });
    expect(model.status).toBe('completed');
    expect(model.provider).toBe('codex');
  });

  it('still projects a Claude tool protocol-marker result as failed', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'Task',
      result: '<tool_use_error>launch failed</tool_use_error>',
    });
    expect(model.status).toBe('failed');
  });

  it('keeps the provider fallback (claude-code) for history replay without toolName', () => {
    const model = buildAgentTaskCardModel({
      result: '<tool_use_error>launch failed</tool_use_error>',
    });
    expect(model.status).toBe('failed');
  });

  it('history replay with an explicit non-Claude provider stays completed', () => {
    const model = buildAgentTaskCardModel({
      result: '<tool_use_error>报告正文</tool_use_error>',
      update: { provider: 'codex', taskId: 'c1', parentToolUseId: 'c1', status: 'running' },
    });
    expect(model.status).toBe('completed');
  });

  it('REPRO: treats a paired final result as terminal when the live update is stale running', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'collab:spawnAgent',
      result: 'child-thread: completed',
      update: {
        provider: 'codex',
        taskId: 'collab-1',
        parentToolUseId: 'collab-1',
        status: 'running',
      },
    });

    expect(model.status).toBe('completed');
  });

  it('REPRO: keeps a V1 spawn running when its paired result is a running state summary', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'collab:spawnAgent',
      result: 'child-thread: running',
      update: {
        provider: 'codex',
        taskId: 'collab-1',
        parentToolUseId: 'collab-1',
        status: 'running',
      },
    });

    expect(model.status).toBe('running');
  });

  it('REPRO: keeps an async Claude Agent running for its launch receipt', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'Agent',
      toolInput: { run_in_background: true, prompt: 'keep working' },
      result: 'Async agent launched successfully.',
      update: {
        provider: 'claude-code',
        taskId: 'agent-1',
        parentToolUseId: 'agent-1',
        status: 'running',
      },
    });

    expect(model.status).toBe('running');
  });

  it('REPRO: keeps a Claude Code 2.1.280 async Agent running and hides its receipt', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'Agent',
      toolInput: { prompt: 'keep working' },
      result: CLAUDE_2_1_280_ASYNC_RECEIPT,
      update: {
        provider: 'claude-code',
        taskId: 'aedc178c75c770875',
        parentToolUseId: 'toolu_1',
        status: 'running',
      },
    });

    expect(model.status).toBe('running');
    expect(model.summary).toBeUndefined();
  });

  it('keeps an async Agent running from the durable run even if the receipt wording changes again', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'Agent',
      toolInput: { prompt: 'keep working' },
      result: 'Background agent queued. id=abc',
      durableStatus: 'running',
      update: {
        provider: 'claude-code',
        taskId: 'abc',
        parentToolUseId: 'toolu_1',
        status: 'running',
      },
    });

    expect(model.status).toBe('running');
  });

  it('REPRO: recognizes the full async Claude Agent launch receipt', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'Agent',
      toolInput: { run_in_background: true, prompt: 'keep working' },
      result: [
        'Async agent launched successfully.',
        "agentId: agent-1 (internal ID - do not mention to user. Use SendMessage with to: 'agent-1' to continue this agent.)",
        'The agent is working in the background. You will be notified automatically when it completes.',
        'Briefly tell the user what you launched and end your response.',
      ].join('\n'),
      update: {
        provider: 'claude-code',
        taskId: 'agent-1',
        parentToolUseId: 'agent-1',
        status: 'running',
      },
    });

    expect(model.status).toBe('running');
  });

  it.each(['in_progress', 'in-progress', 'started', 'active'])(
    'keeps a V1 spawn running for the %s state summary',
    (state) => {
      const model = buildAgentTaskCardModel({
        toolName: 'collab:spawnAgent',
        result: `child-thread: ${state}`,
        update: {
          provider: 'codex',
          taskId: 'collab-1',
          parentToolUseId: 'collab-1',
          status: 'running',
        },
      });

      expect(model.status).toBe('running');
    },
  );

  it('preserves explicit failed and stopped terminal states when a result is present', () => {
    const input = {
      toolName: 'collab:spawnAgent',
      result: 'child-thread: terminal',
      update: {
        provider: 'codex' as const,
        taskId: 'collab-1',
        parentToolUseId: 'collab-1',
      },
    };
    expect(buildAgentTaskCardModel({ ...input, update: { ...input.update, status: 'failed' } }).status)
      .toBe('failed');
    expect(buildAgentTaskCardModel({ ...input, update: { ...input.update, status: 'stopped' } }).status)
      .toBe('stopped');
  });

  it('falls back the title through update → tool input description → prompt', () => {
    expect(buildAgentTaskCardModel({ update: { provider: 'codex', taskId: 't', status: 'running', title: 'From update' } }).title)
      .toBe('From update');
    expect(buildAgentTaskCardModel({ toolName: 'Task', toolInput: { description: 'From desc', prompt: 'p' } }).title)
      .toBe('From desc');
    expect(buildAgentTaskCardModel({ toolName: 'Task', toolInput: { prompt: 'Only prompt' } }).title)
      .toBe('Only prompt');
    expect(buildAgentTaskCardModel({ toolName: 'Task', toolInput: {} }).title).toBeNull();
  });

  it('uses the ACP subagent name as the title before its description', () => {
    expect(buildAgentTaskCardModel({
      toolName: 'acp:subagent',
      toolInput: { name: 'Counter', description: 'Count the rows' },
      result: 'Verified 42 by the child',
    })).toMatchObject({
      provider: 'acp',
      title: 'Counter',
      description: 'Count the rows',
      summary: 'Verified 42 by the child',
    });
  });

  it('falls back to the ACP subagent description when the title is missing from input or update', () => {
    expect(buildAgentTaskCardModel({
      toolName: 'acp:subagent',
      toolInput: { description: 'Count the rows' },
    })).toMatchObject({
      provider: 'acp',
      title: 'Count the rows',
      description: 'Count the rows',
    });
    expect(buildAgentTaskCardModel({
      toolName: 'acp:subagent',
      toolInput: { description: 'Count the rows' },
      update: {
        provider: 'acp',
        taskId: 'acp-subagent-1',
        status: 'completed',
        description: 'Count the rows',
      },
    })).toMatchObject({
      provider: 'acp',
      title: 'Count the rows',
      description: 'Count the rows',
    });
  });

  it('infers status (result → completed) and provider (collab → codex), and surfaces usage', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'collab:run',
      toolInput: { description: 'Sub task' },
      result: 'finished',
      update: { provider: 'codex', taskId: 't', status: 'completed', usage: { totalTokens: 9, toolUses: 2, durationMs: 5000 }, lastToolName: 'Bash' },
    });
    expect(model).toMatchObject({
      status: 'completed',
      provider: 'codex',
      summary: 'finished',
      totalTokens: 9,
      toolUses: 2,
      durationMs: 5000,
      lastToolName: 'Bash',
    });
  });

  it('defaults status to running with no update/result and provider from tool name', () => {
    const model = buildAgentTaskCardModel({ toolName: 'Task', toolInput: { description: 'x' } });
    expect(model.status).toBe('running');
    expect(model.provider).toBe('claude-code');
  });

  it('surfaces the codex spawn receipt as structured spawnedAgentName, not raw summary', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'collab:spawn',
      toolInput: { name: '/root/survey_startup', agentThreadId: 't-2' },
      result: '/root/survey_startup',
    });
    expect(model.spawnedAgentName).toBe('survey_startup');
    expect(model.title).toBe('survey_startup');
    expect(model.summary).toBeUndefined();
    expect(model.status).toBe('completed');
    expect(model.provider).toBe('codex');
  });

  it('drops the spawn receipt once live subagent state exists (card parity with claude)', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'collab:spawn',
      toolInput: { name: '/root/survey_startup', agentThreadId: 't-2' },
      result: '/root/survey_startup',
      update: {
        provider: 'codex',
        taskId: 'spawn-1',
        status: 'running',
        title: '/root/survey_startup',
        usage: { totalTokens: 1200, toolUses: 3, durationMs: 4200 },
      },
    });
    expect(model.spawnedAgentName).toBeUndefined();
    expect(model.summary).toBeUndefined();
    expect(model.status).toBe('running');
    expect(model.totalTokens).toBe(1200);
    expect(model.toolUses).toBe(3);
    expect(model.durationMs).toBe(4200);
    expect(model.title).toBe('survey_startup');
  });

  it('strips nested Codex addresses before truncation without changing the source', () => {
    const update: AgentTaskUpdate = {
      provider: 'codex', taskId: 'nested', status: 'running',
      title: `/root/${'parent_'.repeat(24)}/cache_rules`,
    };
    expect(buildAgentTaskCardModel({ update }).title).toBe('cache_rules');
    expect(update.title).toContain('/root/');
    for (const provider of ['claude-code', 'pi'] as const) {
      expect(buildAgentTaskCardModel({ update: { ...update, provider, title: '/root/cache_rules' } }).title)
        .toBe('/root/cache_rules');
    }
    for (const title of ['检查缓存规则', 'Read /root/cache_rules', '/tmp/cache_rules']) {
      expect(buildAgentTaskCardModel({ update: { ...update, title } }).title).toBe(title);
    }
  });

  it('leaves future rich collab:spawn results (agentsStates summaries) untouched', () => {
    const model = buildAgentTaskCardModel({
      toolName: 'collab:spawn',
      toolInput: { name: '/root/survey_startup' },
      result: 'thread-2: done',
    });
    expect(model.spawnedAgentName).toBeUndefined();
    expect(model.summary).toBe('thread-2: done');
  });
});

describe('isSubagentResultError', () => {
  it('returns false for empty/undefined/null', () => {
    expect(isSubagentResultError(undefined)).toBe(false);
    expect(isSubagentResultError('')).toBe(false);
    expect(isSubagentResultError('   ')).toBe(false);
  });

  it('returns true for Claude protocol <tool_use_error>', () => {
    expect(isSubagentResultError('<tool_use_error>Authentication failed</tool_use_error>')).toBe(true);
  });

  it('returns false for generic <error> prefix (too generic for work product)', () => {
    expect(isSubagentResultError('<error>Transport failure</error>')).toBe(false);
    expect(isSubagentResultError('<error>校验报告</error>')).toBe(false);
  });

  it('returns false for JSON with error-looking fields (authority boundary)', () => {
    expect(isSubagentResultError('{"errors":["not found"]}')).toBe(false);
    expect(isSubagentResultError('{"status":"failed"}')).toBe(false);
    expect(isSubagentResultError('{"stderr":"something went wrong"}')).toBe(false);
    expect(isSubagentResultError('{"error":"custom message"}')).toBe(false);
    expect(isSubagentResultError('{"success":false}')).toBe(false);
    expect(isSubagentResultError('{"ok":false}')).toBe(false);
  });

  it('returns false for natural language error phrases', () => {
    expect(isSubagentResultError('failed to launch')).toBe(false);
    expect(isSubagentResultError('unable to start the service')).toBe(false);
    expect(isSubagentResultError('Error: something happened')).toBe(false);
  });
});

describe('isClaudeSubagentToolName', () => {
  it('accepts only Claude subagent tools', () => {
    expect(isClaudeSubagentToolName('Agent')).toBe(true);
    expect(isClaudeSubagentToolName('Task')).toBe(true);
  });

  it('rejects tools whose successful output may legitimately start with <tool_use_error>', () => {
    expect(isClaudeSubagentToolName('Bash')).toBe(false);
    expect(isClaudeSubagentToolName(PI_SUBAGENT_TOOL_NAME)).toBe(false);
    expect(isClaudeSubagentToolName('collab:spawn')).toBe(false);
    expect(isClaudeSubagentToolName('collab:spawnAgent')).toBe(false);
    expect(isClaudeSubagentToolName('Workflow')).toBe(false);
    expect(isClaudeSubagentToolName(undefined)).toBe(false);
  });
});
