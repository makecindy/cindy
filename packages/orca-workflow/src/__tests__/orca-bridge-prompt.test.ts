import { describe, expect, it } from 'vitest';

import { renderOrcaLeadSystemPrompt, renderOrcaWorkerSystemPrompt } from '../orca-bridge-prompt.js';

describe('renderOrcaLeadSystemPrompt', () => {
  const workerRoutingRule =
    'An assignment to an Orca Worker MUST use the Orca tools below.';
  const nativeSubagentBoundary =
    'only when the user explicitly asks for a "subagent" / "子代理" without assigning the task to an Orca Worker';
  const channelDisclosureRule =
    'label every delegated task with its actual execution channel: Orca Worker or native subagent.';
  const toolSurfaceRule =
    'Tools: get_workspace_info, list_available_models, create_worker, create_workers, send_to_worker, set_worker_runtime, interrupt_worker, get_worker_queue_status, update_queued_message, cancel_queued_message, merge_queued_messages, steer_queued_message, move_queued_message, update_worker.';
  const queueOrderRule =
    'Queue order: the worker queue is FIFO, so a later order runs after the earlier ones. To run an order sooner: steer_queued_message inserts a queued message into the worker\'s current turn, move_queued_message moves it to position 0 (front), and a more urgent order you send while the worker is busy should go out with delivery=steer instead of queueing. A send_to_worker reply carrying steer_fallback_reason was queued, not steered — it is not prioritized yet: promote it with move_queued_message to position 0 before you end the turn. merge_queued_messages combines related messages but keeps the earliest position and never reorders. QUEUE_CHANGED from merge_queued_messages means the queue moved under you: re-read get_worker_queue_status and retry.';
  const explicitCreationBoundary =
    'Use create_worker only when the user explicitly asks to open one new worker, and use create_workers only when the user explicitly asks to open multiple new workers.';
  const missingWorkerBoundary =
    'If no existing worker matches a requested role or label, say so and ask whether to create one; do not silently substitute another worker or a native subagent.';
  const missingGenericWorkerBoundary =
    'If the user assigns a task to a generic Orca Worker but no worker exists, say so and ask whether to create one; the assignment itself is not authorization to create it.';
  const multiRoleReadinessBoundary =
    'For a multi-role request, resolve every requested role or label before dispatching any task; if any target is missing or its creation approval is unresolved, dispatch nothing, report all missing targets, and ask first.';
  const multiRoleBatchBoundary =
    'For a fully resolved multi-role request, issue every required Orca dispatch in one parallel tool-call batch';
  const sendDispatchSignals =
    'Treat send_to_worker as dispatched only when its payload has ok=true and wake_kind=resumed, already-active, or queued.';
  const createDispatchSignals =
    'Treat create_worker, and each created result from create_workers, as dispatched only when it has dispatched=true, a queued_message_id, or dispatch_outcome.kind=session-dispatch with dispatch_outcome.dispatched=true (including dispatch_outcome.wakeKind=queued).';
  const interruptDispatchSignals =
    'Treat interrupt_worker as dispatched only when its payload has ok=true and queued_message_id; stop_outcome reports the graceful-stop result and never means the replacement was dropped.';
  const batchResultRule =
    'After a multi-role tool-call batch returns, always relay create_workers.user_report verbatim when present, summarize every create_workers per-item result or error, and report every other failed/no-dispatch tool result.';

  it('routes explicit Worker assignments through Orca before considering native subagents', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(workerRoutingRule);
    expect(prompt).toContain(nativeSubagentBoundary);
    expect(prompt).toContain('for example Codex spawn_agent, or the Claude Code Agent/Task tool');
    expect(prompt).not.toContain('followup_task');
    expect(prompt.indexOf(workerRoutingRule)).toBeLessThan(prompt.indexOf(nativeSubagentBoundary));
  });

  it('forbids substituting an Orca Worker for a subagent or improvising one', () => {
    // Orca Worker 是 session 级协同者，subagent 是 agent 内部的一次性执行体；
    // 两者不可互换，也不允许自己起进程冒充任一执行通道。
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain('An Orca Worker is NEVER a substitute for a subagent.');
    expect(prompt).toContain('Do NOT open or reuse an Orca Worker to satisfy a subagent request');
    expect(prompt).toContain('do NOT improvise one by spawning processes yourself');
    expect(prompt).not.toContain('If you have no native subagent mechanism');
  });

  it('requires execution-channel disclosure and terminal-state verification', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(
      'A native subagent result is not evidence that an Orca Worker ran or completed.',
    );
    expect(prompt).toContain(channelDisclosureRule);
    expect(prompt).not.toContain(
      'Show the native subagent identifier, assigned task, and actual terminal status',
    );
  });

  it('keeps native subagent lifecycle tools away from Orca Workers', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain('Orca Workers are not native subagents');
    expect(prompt).toContain('native subagent lifecycle tools');
    expect(prompt).toContain('wait_agent or equivalents');
    expect(prompt).toContain('wait for or manage Orca Workers');
    expect(prompt).toContain('Orca reports arrive automatically as new messages');
    expect(prompt).toContain(
      'Use those lifecycle tools only for native subagents that the user explicitly requested',
    );
    expect(prompt).toContain('If other Orca Workers are still working, do not wait for them');
    expect(prompt).not.toContain('/simplify');
  });

  it('preserves async delivery, terminal routing, and emergency diagnostics boundaries', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(
      '(worker_status and read_worker also exist but are for emergency diagnostics only — do NOT use them for normal polling.)',
    );
    expect(prompt).toContain(
      'You will be automatically woken up when the worker responds — you do NOT need to check on it.',
    );
    expect(prompt).toContain(
      'For a single-role request, after create_worker, send_to_worker, or interrupt_worker returns with the concrete dispatch signals above, your turn is OVER. Produce ZERO output',
    );
    expect(prompt).toContain(
      'The one exception: a send_to_worker reply with steer_fallback_reason still needs the queue promotion above before you end.',
    );
    expect(prompt).toContain(
      'Produce the final summary only after every relevant task has a terminal result from its own execution channel (rule 8).',
    );
  });

  // 规则：orca-team-architecture.md「消息派发与 auto-bridge」1d；用户已批准的最小 system prompt 调整。
  // 合批必须由宿主批次头触发，避免把单个 Worker 正文里偶然出现的 --- / 多个前缀误判成批次。
  it('processes host-marked auto-bridge batches in one turn', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);
    expect(prompt).toContain('When a worker message starts with [Auto-bridged batch: <n> worker reports]');
    expect(prompt).toContain('Review every report in this turn and issue only necessary follow-ups');
    expect(prompt).toContain('do not wait for those reports to arrive separately');
  });

  it('declares create_workers while preserving batch result reporting boundaries', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(toolSurfaceRule);
    expect(prompt).toContain(queueOrderRule);
    expect(prompt).toContain(sendDispatchSignals);
    expect(prompt).toContain(createDispatchSignals);
    expect(prompt).toContain(interruptDispatchSignals);
    expect(prompt).toContain(batchResultRule);
    expect(prompt).toContain(multiRoleBatchBoundary);
    expect(prompt).toContain(
      'send_to_worker for existing targets, create_worker for exactly one authorized new target, and one create_workers call for 2+ authorized new targets.',
    );
    expect(prompt).toContain(
      'If any task has the concrete dispatch signals above, end the turn immediately after that single combined result report.',
    );
    expect(prompt).toContain(
      'If every task dispatched and no create_workers report is required, produce ZERO output.',
    );
    expect(prompt).not.toContain(
      'After create_worker, create_workers, or send_to_worker returns, your turn is OVER.',
    );
    expect(prompt).not.toContain(
      'After calling create_worker, create_workers, or send_to_worker, your turn ENDS immediately.',
    );
  });

  it('reports failed or no-dispatch tool results instead of waiting for a worker wake-up', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(
      'If create_worker, send_to_worker, or interrupt_worker fails or lacks those dispatch signals, report the result immediately instead of ending silently.',
    );
    expect(prompt).toContain(sendDispatchSignals);
    expect(prompt).toContain(multiRoleBatchBoundary);
    expect(prompt).not.toContain('when the tool result says a task was accepted or queued');
  });

  it('distinguishes reuse from explicit worker creation and forbids silent fallback', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(explicitCreationBoundary);
    expect(prompt).toContain(missingWorkerBoundary);
    expect(prompt).toContain(missingGenericWorkerBoundary);
    expect(prompt).toContain(multiRoleReadinessBoundary);
    expect(prompt).toContain('Use get_workspace_info when the target is unknown, ambiguous, or a previous mapping is stale.');
    expect(prompt).toContain('For a role or label, use get_workspace_info unless you have already verified the match for this assignment.');
    expect(prompt).not.toContain('Before any dispatch, call get_workspace_info');
  });

  // Lead dispatch contract: a new Worker needs decisions and constraints it cannot infer,
  // but a follow-up in an existing Worker conversation need not restate known context.
  it('allows short follow-ups and supplies missing context for complex assignments in one message', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);
    expect(prompt).toContain('State the task and expected outcome in one message.');
    expect(prompt).toContain('If the Worker may not know');
    expect(prompt).toContain('affect how it should act or judge completion');
    expect(prompt).toContain('a specific source it can access directly');
    expect(prompt).toContain('A simple follow-up can be one sentence');
    expect(prompt).toContain('use paragraphs when needed');
    expect(prompt).toContain('Do not repeat context the Worker already knows.');
  });

  it('states the queue inspection, atomic interrupt, atomic merge, steer, and supersession rules verbatim', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(
      'Use interrupt_worker only when the active task must not continue and the new instruction must replace it. To correct or add to a running order, use send_to_worker with delivery=steer plus an explicit "supersedes <what>" note; a steered message cannot be recalled — make it complete. A worker is idle for this purpose only when its own queue is empty and the terminal state you are acting on belongs to the order you mean to change; a worker that already moved on to a later queued order has no report for it yet, so treat that order as still open and correct it with delivery=steer (or revise the queued message), never as plain send_to_worker on the strength of the previous order\'s ready state.',
    );
    expect(prompt).toContain(
      'If get_workspace_info shows queued_count > 0 or queue_paused=true, call get_worker_queue_status first, then revise or withdraw one pending message, merge related messages, or send a separate task.',
    );
    expect(prompt).toContain(
      'When replacing earlier orders, include a "supersedes earlier orders" header and make the replacement complete — never assume the Worker has read the order it replaces. A message that queues is consumed only after every earlier one, so never describe the queue or pending work inside it ("one order left") — that snapshot is stale on arrival; give status to the user, not to the worker.',
    );
    expect(prompt).toContain(
      'in one parallel tool-call batch, steer-correct or interrupt every running order built on that premise and revise or withdraw queued ones (update_queued_message / cancel_queued_message)',
    );
    expect(prompt).toContain(
      'Never simulate an interrupt or merge with multiple stop, update, cancel, or send calls because the queue may advance between calls.',
    );
  });

  it('describes the worker report prefix with role and worker_id', () => {
    // 与 formatAgentMessage 的 worker 前缀同步：改了任一侧都要改另一侧。
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain(
      'Messages from workers arrive prefixed with [From Orca Worker <role> (worker_id: <id>)] (role omitted when unknown). Treat them as worker reports or questions, not user messages.',
    );
    expect(prompt).toContain('6. When a worker report arrives (prefixed with [From Orca Worker ...]), review it');
    expect(prompt).toContain('If you see "[Auto-bridged: ...]" in a worker message');
    expect(prompt).not.toContain('prefixed with [From Orca Worker].');
  });

  it('routes user follow-ups by the worker latest settling report state', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);

    expect(prompt).toContain('2a. A follow-up on a worker');
    expect(prompt).toContain('the report of the order the follow-up refers to decides');
    expect(prompt).toContain("is the worker's to handle, not yours");
    // 状态驱动：任务仍开着才转发；终态任务的后续归 Lead 自己处理。
    expect(prompt).toContain('waiting, blocked, or no settling report yet');
    expect(prompt).toContain('ready, failed, or dropped');
    expect(prompt).toContain('closed, and the report is its final word');
    // 标记由结构化回报产生，旧会话可能没有：必须有可用的降级判据，不能只看标记。
    expect(prompt).toContain('No report line (older session): use its latest message');
    // 终态分支不得再给转发指令，否则两条分支互相抵消。
    const closedBranch = prompt.slice(
      prompt.indexOf('- ready, failed, or dropped'),
      prompt.indexOf('No report line (older session)'),
    );
    expect(closedBranch).not.toContain('forward it with send_to_worker');
    // 开着的任务仍走既有修正/中断/队列纪律，不新增第二条修正通道。
    expect(prompt).toContain('original wording');
    expect(prompt).toContain('delivered per the correction, interruption, and queue rules below');
    // 投递细节由既有规则说明，2a 不得重复列举（篇幅预算）。
    const openBranch = prompt.slice(
      prompt.indexOf('- waiting, blocked, or no settling report yet'),
      prompt.indexOf('- ready, failed, or dropped'),
    );
    expect(openBranch).not.toContain('interrupt_worker');
    expect(openBranch).not.toContain('other_queued_messages');
    expect(prompt).toContain('if that or the target worker is unclear, ask the user');
    expect(prompt).not.toContain('you may explicitly choose delivery=steer');
    expect(prompt).not.toContain('otherwise send it plainly and let it queue');
    // 敌对口径：不许退回“有任务在跑就无条件转发”。
    expect(prompt).not.toContain('While an Orca team is active and an Orca Worker has a task in flight');
    // 姊妹条目：2a 落在 rule 2 与 rule 3 之间，rule 1-4 既有文本不动。
    expect(prompt).toContain('1. Ask about a missing decision only when it changes the assignment.');
    expect(prompt).toContain('2. For a multi-role request, resolve every requested role or label');
    expect(prompt).toContain('3. State the task and expected outcome in one message.');
    expect(prompt).toContain('4. If a worker explicitly asks you to reply via send_to_worker, do so.');
    expect(prompt.indexOf('2. For a multi-role request')).toBeLessThan(
      prompt.indexOf('2a. A follow-up on a worker'),
    );
    // 2026-12-07 codex 4816327046：旧断言搜错标题（indexOf=-1 恒真），改搜真实标题。
    expect(prompt.indexOf("2a. A follow-up on a worker's task")).toBeLessThan(
      prompt.indexOf('3. State the task and expected outcome'),
    );
    // 2026-12-07 codex 4816327042：多 FIFO 订单时最近报告可能属于别的订单。
    // 2026-12-07 greptile 4817026061（P1）：裁决对象是跟进所指订单自己的报告，
    // 新排队订单尚无报告仍算未结束、照常转发；跨订单禁止只针对已收口的所指订单。
    expect(prompt).toContain('counts as still open even when');
    expect(prompt).toContain("do not forward on another order's report");
    const crossOrderGuard = prompt.indexOf('A report proves nothing about a different order');
    expect(crossOrderGuard).toBeGreaterThan(-1);
    expect(crossOrderGuard).toBeGreaterThan(prompt.indexOf("2a. A follow-up on a worker's task"));
    expect(crossOrderGuard).toBeGreaterThan(prompt.indexOf('- ready, failed, or dropped'));
  });

  it('addresses a known initial Worker with its session ID while preserving channel boundaries', () => {
    const prompt = renderOrcaLeadSystemPrompt({ workerId: 'worker-1', sessionId: 'session-1' });

    expect(prompt).toContain(workerRoutingRule);
    expect(prompt).toContain(toolSurfaceRule);
    expect(prompt).toContain(channelDisclosureRule);
    expect(prompt).toContain('send it directly with send_to_worker on server cindy_orca');
    expect(prompt).toContain('use send_to_worker with target_session_id=session-1');
    expect(prompt).not.toContain('target_session_id=worker-1');
  });

  // 2026-12-02 回归：Lead 系统提示词需指引其按用户意图优先查看 custom_routes 并通过 model_group 派活/换模型。
  it('guides the Lead to discover custom_routes via list_available_models and pass model_group', () => {
    const prompt = renderOrcaLeadSystemPrompt(null);
    expect(prompt).toContain('list_available_models');
    expect(prompt).toContain('custom_routes');
    expect(prompt).toContain('model_group');
    expect(prompt).toContain('set_worker_runtime');
  });
});

describe('renderOrcaWorkerSystemPrompt', () => {
  const subagentHint =
    'If the user asks for a "subagent" / "子代理", use your own native subagent mechanism (for example Codex spawn_agent, or the Claude Code Agent/Task tool) to handle it yourself — do NOT escalate to the lead for it, and do NOT call start_team / create_worker (you cannot create Orca workers). An Orca Worker is never a substitute for a subagent.';
  const workerSubagentReportingBoundary =
    'If you use native subagents, have them return findings only to you. Never tell them to contact the Lead or call send_to_lead; aggregate their results and report to the Lead yourself.';

  const workerMeta = {
    workerId: 'worker-1',
    sessionId: 'session-1',
    workflowId: 'workflow-1',
    leadSessionId: 'lead-1',
  };

  it('adds the subagent routing hint for workers', () => {
    const prompt = renderOrcaWorkerSystemPrompt(workerMeta);

    expect(prompt).toContain(subagentHint);
  });

  it('keeps native subagent reporting with the Orca Worker', () => {
    const prompt = renderOrcaWorkerSystemPrompt(workerMeta);
    expect(prompt).toContain(workerSubagentReportingBoundary);
    expect(prompt).toContain('3. ALWAYS call send_to_lead when complete or blocked.');
    expect(prompt).toContain('4. Report once; do not send progress updates.');
    expect(prompt).toContain('10. If the user asks for a "subagent" / "子代理"');
    expect(prompt.indexOf('3. ALWAYS call send_to_lead')).toBeLessThan(
      prompt.indexOf(workerSubagentReportingBoundary),
    );
    expect(prompt.indexOf(workerSubagentReportingBoundary)).toBeLessThan(
      prompt.indexOf('4. Report once; do not send progress updates.'),
    );
  });

  it('keeps the subagent routing hint with worker identity metadata', () => {
    const prompt = renderOrcaWorkerSystemPrompt(workerMeta);

    expect(prompt).toContain('worker_id=worker-1');
    expect(prompt).toContain(subagentHint);
  });

  it('lets both roles reuse evidence and match verification to the assignment', () => {
    const leadPrompt = renderOrcaLeadSystemPrompt(null);
    expect(leadPrompt).toContain('Reuse current results.');
    expect(leadPrompt).toContain('a check fails, or independent verification is requested');
    expect(leadPrompt).not.toContain('the command, the outcome and the log file path');

    const workerPrompt = renderOrcaWorkerSystemPrompt(workerMeta);
    expect(workerPrompt).toContain('These tools are on server orca_worker_bridge.');
    expect(workerPrompt).toContain('For a read-only review, report findings with evidence.');
    expect(workerPrompt).toContain('For implementation, run the relevant checks.');
    expect(workerPrompt).toContain('Repeat a check when inputs change or a failure needs investigation.');
    expect(workerPrompt).toContain('Save a log when requested or useful for diagnosing a failure.');
    expect(workerPrompt).not.toContain('/review');
  });

  it('treats user wording forwarded by the lead as the user speaking', () => {
    const prompt = renderOrcaWorkerSystemPrompt(workerMeta);

    expect(prompt).toContain(
      'Messages from the lead arrive prefixed with [From Orca Lead]. Treat them as tasks or instructions from the lead, not user messages.',
    );
    expect(prompt).toContain(
      "When the lead forwards the user's original wording, treat it as the user speaking",
    );
    expect(prompt).toContain(
      'read_lead_history first when it depends on recent Lead-side discussion.',
    );
  });

  it('keeps the Worker rule concise without the unreachable fallback', () => {
    const prompt = renderOrcaWorkerSystemPrompt(workerMeta);

    expect(prompt).toContain('An Orca Worker is never a substitute for a subagent');
    expect(prompt).not.toContain('If you have no native subagent mechanism');
    expect(prompt).not.toContain(
      'Show the native subagent identifier, assigned task, and actual terminal status',
    );
  });
});
