import { isSteerUserRow, isContinuationMessage, isOwnUserBubble, sharedTaskAuthorAccountId, sharedTaskAuthorName, isHookSchedulerOrigin, redactSensitiveText,
  AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD, AUTOMATION_USER_MESSAGE_COLLAPSED_LINES,
  LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD, LONG_USER_MESSAGE_COLLAPSED_LINES, shouldAutoCollapseUserMessageContent } from './protocol.generated';
import { readBotDirectMessageMeta } from './protocol.generated';
import { toolLabels } from './taskWork';
import { feedbackText } from './interfaceFeedback';
import { editSource } from './messageEdit';
import { readChatReplyQuote, normalizeAskQuestions, normalizeAskSkippedKeys, classifyAskUserCard, isAsyncQuestionReplyClientId,
  asyncQuestionReplyDisplayText, questionToolImageRefs, answerKey, askQuestionOptions, askAnswerError, encodeMultiSelectAnswer,
  selectionFromAnswer, buildPermissionReviewPresentation, readVoiceCallRecord, formatCompactTokens, resolveSessionTotalMoney, messageCostParts, isSyntheticTriggerText, isAnsweredAsyncQuestionClientId,
  parseToolResultCompactionMarker, formatToolResultCompactionBytes } from './protocol.generated';

import { isAgentTaskToolCall, normalizeAgentTaskTerminalStatus, isAgentPlanToolName, isPlanUserBoundary } from './protocol.generated';
import { historyFileReference } from './messageAttachments';

import { splitRichAnswer, classifyChatPathLinkTarget, classifyInlineCodePathCandidate, findBareFilePathMatch, resolveChatAbsPath, toWorkdirRel } from './protocol.generated';
export function messageFileTarget(url, workdir) {
  const candidate = classifyChatPathLinkTarget(url);
  if (!candidate || !workdir) return;
  const relPath = toWorkdirRel(workdir, resolveChatAbsPath(candidate.href, workdir));
  if (relPath === null) return;
  return { type: candidate.directoryShape ? 'dir' : 'file', relPath, name: relPath.split('/').pop() || workdir, line: candidate.line };
}
export { formatDuration as workElapsed } from './protocol.generated';
export { tokenizeThinkingText } from './protocol.generated';

function decode(content) {
  if (typeof content !== 'string') return content;
  try { return JSON.parse(content); } catch { return content; }
}

export function approvalKey(request) {
  if (request.kind !== 'permission') return '';
  const p = buildPermissionReviewPresentation(request);
  return p.riskSummary ? JSON.stringify([request.requestId, request.toolName, request.input, p.title, p.description, p.sourceDescription, p.riskSummary, p.code]) : '';
}

function body(content) {
  if (typeof content === 'string') {
    if (/^\s*[[{]/.test(content)) {
      try { return body(JSON.parse(content)) || content; } catch { }
    }
    return content;
  }
  if (typeof content?.text === 'string') {
    const names = [...(Array.isArray(content.images) ? content.images.map(a => a?.originalName || '图片') : []),
      ...(Array.isArray(content.files) ? content.files.map(a => a?.name || '文件') : [])];
    return [content.text, ...names].filter(Boolean).join('\n');
  }
  if (Array.isArray(content)) return content.filter(i => i?.type === 'text').map(i => i.text).join('\n');
  return '';
}

function emptyTextContent(content) {
  if (content == null) return true;
  if (typeof content === 'string') return !content.trim();
  if (Array.isArray(content)) return content.every(part => part?.type === 'text' && typeof part.text === 'string' && !part.text.trim());
  return typeof content.text === 'string' && !content.text.trim() &&
    (content.kind === 'thinking' || Object.keys(content).length === 1);
}

export function redactErrorDetails(text) {
  return typeof text === 'string' && text ? redactSensitiveText(text) : '';
}

export function userMessageCollapseInfo(text, automation = false) {
  const threshold = automation ? AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD : LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD;
  const maxLines = automation ? AUTOMATION_USER_MESSAGE_COLLAPSED_LINES : LONG_USER_MESSAGE_COLLAPSED_LINES;
  return { collapsible: typeof text === 'string' && shouldAutoCollapseUserMessageContent(text, threshold), maxLines };
}

function readAutomationOrigin(row) {
  const origin = row.agentMeta?.origin;
  if (!origin || typeof origin !== 'object' || origin.kind !== 'scheduler' || isHookSchedulerOrigin(origin)) return undefined;
  const scheduleId = typeof origin.scheduleId === 'string' && origin.scheduleId.trim() ? origin.scheduleId.trim() : undefined;
  const scheduleName = typeof origin.scheduleName === 'string' && origin.scheduleName.trim() ? origin.scheduleName.trim() : undefined;
  if (!scheduleId && !scheduleName) return {};
  return { ...(scheduleId ? { scheduleId } : {}), ...(scheduleName ? { scheduleName } : {}) };
}

export function hasMessageContent(row) {
  if (row.role === 'user' && isAnsweredAsyncQuestionClientId(row.clientId)) return false;
  if (row.role === 'error') return true;
  return !!(row.title || row.voiceCall || row.media?.length || row.quote);
}

function questionReceipt(content) {
  if (!content || typeof content !== 'object') return;
  const { status, question, reply } = content;
  if (!['answered', 'cancelled', 'expired', 'pending'].includes(status) &&
      !(status == null && typeof question === 'string' && typeof reply === 'string')) return;
  const card = classifyAskUserCard({
    status: status === 'answered' || status == null ? 'answered' : 'expired',
    questions: normalizeAskQuestions(content.questions),
    legacyQuestion: typeof question === 'string' ? question : undefined,
    legacyReply: typeof reply === 'string' ? reply : undefined,
    answers: content.answers,
    skippedKeys: normalizeAskSkippedKeys(content.skippedKeys),
    withdrawalReason: status === 'cancelled' ? content.withdrawalReason : undefined,
    answeredBy: content.answeredBy,
  });
  if (!card.items.length) return;
  return { kind: card.kind, canFollowUp: card.canFollowUp, requestId: typeof content.requestId === 'string' ? content.requestId.trim() : undefined, pending: status === 'pending',
    answered: card.answeredCount, reason: card.withdrawalReason, responder: card.answeredBy,
    items: card.items.map(item => ({ key: item.key, definition: item.question, label: item.question.question, status: item.status, answers: item.answerItems })) };
}

function callTranscript(record) {
  const handoffsByInput = new Map();
  for (const task of record.handoffs) {
    const list = handoffsByInput.get(task.inputId);
    if (list) {
      const idx = list.findIndex(item => item.id === task.id);
      if (idx >= 0) list[idx] = task;
      else list.push(task);
    } else {
      handoffsByInput.set(task.inputId, [task]);
    }
  }
  const lines = [];
  for (const turn of record.turns) {
    const turnHandoffs = handoffsByInput.get(turn.id) || [];
    handoffsByInput.delete(turn.id);
    if (turnHandoffs.length <= 1) {
      const handoff = turnHandoffs[0];
      const status = handoff?.state || (turn.role === 'user' && turn.failed ? 'send-failed' : undefined);
      if (turn.text.trim() || handoff) lines.push({ role: turn.role, text: turn.text, status });
    } else {
      if (turn.text.trim()) lines.push({ role: turn.role, text: turn.text, status: undefined });
      for (const task of turnHandoffs) {
        lines.push({ role: turn.role, text: task.text || turn.text, status: task.state });
      }
    }
  }
  for (const list of handoffsByInput.values()) {
    for (const task of list) lines.push({ role: 'user', text: task.text, status: task.state });
  }
  if (!lines.length) return undefined;
  return { startedAt: record.startedAt, endedAt: record.endedAt, lines };
}

export function messageTimestamp(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function isTurnBoundary(row) {
  return row.role === 'user' && !row.agentMeta?.parentUuid;
}

function messageMetadata(row, content, text, hasMedia) {
  if (row.role !== 'user' && row.role !== 'assistant') return {};
  const meta = row.agentMeta || {};
  const assistant = row.role === 'assistant';
  const boundary = isTurnBoundary(row);
  const eligible = !row.systemCardType && !meta.parentUuid && !meta.autoResume && !meta.failedSamplingAttempt && !isAnsweredAsyncQuestionClientId(row.clientId) &&
    !meta.isStreaming && !meta.streaming && !content?.isStreaming && !content?.streaming &&
    (assistant ? !!text.trim() : (!!text.trim() || hasMedia) && !isSyntheticTriggerText(text));
  const streaming = assistant && !!(meta.isStreaming || meta.streaming || content?.isStreaming || content?.streaming);
  const fields = { ...(streaming ? { streaming } : {}), quote: readChatReplyQuote(content?.replyQuote) || undefined, createdAt: messageTimestamp(row.createdAt), boundary, eligible };
  if (!assistant || !eligible) return fields;
  const total = resolveSessionTotalMoney({ totalMoney: meta.userTurnCost, totalCostUsd: meta.userTurnCostUsd });
  const money = total || resolveSessionTotalMoney({ totalMoney: meta.turnCost, totalCostUsd: meta.turnCostUsd });
  let parts;
  if (money) {
    const estimate = total ? meta.userTurnCostIsEstimate : meta.turnCostIsEstimate;
    const projected = estimate ? { ...money, approximate: true, kind: 'value-estimate' } : money;
    const { conversation, additional } = messageCostParts(projected, meta.turnUsageDetails);
    parts = [...conversation, ...additional].map(({ amount, currency, kind }) => {
      const symbol = currency === 'USD' ? '$' : '¥';
      const value = amount >= 1000 ? (amount / 1000).toFixed(1) + 'k' : amount >= 10 ? String(Math.round(amount)) :
        amount >= 0.01 ? amount.toFixed(2) : amount >= 0.001 ? amount.toFixed(3) : '0.001';
      return { value: (amount < 0.001 ? '<' : '') + symbol + value, estimated: kind === 'value-estimate' };
    });
  }
  const tokens = meta.turnUsageDetails?.totalTokens;
  const hasTokens = Number.isFinite(tokens) && tokens > 0;
  return { ...fields, sealed: meta.turnCompleted === true || !!money || hasTokens,
    usage: parts?.length ? parts : hasTokens ? [{ value: formatCompactTokens(tokens) + ' tokens', estimated: false }] : undefined };
}

export function messageActionRows(history, running, forkAllowed, editAllowed = false, pendingQuestions, originId) {
  const rows = [];
  for (const row of history) {
    if (!hasMessageContent(row) || (row.id !== originId && row.questionHistory?.pending &&
        (!pendingQuestions || pendingQuestions.has(row.questionHistory.requestId)))) continue;
    if (row.role === 'auto-resume' && rows.at(-1)?.role === 'auto-resume') {
      const previous = rows.pop();
      rows.push(previous.boundary && !row.boundary ? { ...row, boundary: true } : row);
    } else rows.push(row);
  }
  const finals = new Set();
  let last, latestUser, sealed = false;
  for (const row of rows) {
    if (row.boundary ?? row.role === 'user') {
      if (last && !sealed) finals.add(last);
      last = undefined;
      sealed = false;
    }
    if (row.role === 'user' && row.boundary !== false && row.realUser !== false) latestUser = row;
    if (row.role === 'assistant' && !row.voiceCall && (row.eligible ?? !!row.title)) {
      last = row;
      if (row.sealed) { finals.add(row); sealed = true; }
    }
  }
  if (!running && last && !sealed) finals.add(last);
  let priorUser = false;
  let earlierUser = false;
  return rows.map(row => {
    const user = row.role === 'user' && row.eligible !== false;
    const actions = user || finals.has(row);
    const forkable = actions && !!row.clientId && forkAllowed && (!user || priorUser);
    const rewindable = user && !!row.clientId && row.realUser !== false && earlierUser;
    if (row.boundary ?? user) {
      priorUser = true;
      if (row.realUser !== false) earlierUser = true;
    }
    const editPlacement = user && row === latestUser && row.clientId && editAllowed && row.editSource ?
      (running ? 'menu' : 'inline') : undefined;
    return actions ? { ...row, actions: true, rewindable, forkable, editPlacement } : row;
  });
}

export function taskPage(rows, task, viewer = {}) {
  const page = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row?.id || row.sessionId !== task || seen.has(row.id)) continue;
    seen.add(row.id);
    if (row.role === 'user' && row.agentMeta?.autoResume === true) {
      const outcome = row.agentMeta.autoResumeOutcome;
      const title = feedbackText(outcome === 'failed' ? 'resume_failed' : outcome === 'succeeded' ? 'resume_succeeded' : 'resume_neutral');
      page.push({ id: row.id, clientId: row.clientId || '', role: 'auto-resume', title,
        boundary: isTurnBoundary(row), realUser: false, createdAt: messageTimestamp(row.createdAt) });
      continue;
    }
    const direct = row.role === 'assistant' && readBotDirectMessageMeta(row.agentMeta?.botDirectMessage);
    if (direct) {
      page.push({id:row.id,clientId:row.clientId || '',role:'assistant',title:direct.preview || direct.peerBotName || direct.peerBotId,
        createdAt:messageTimestamp(row.createdAt),direct});
      continue;
    }
    const call = row.role === 'assistant' && readVoiceCallRecord(row.agentMeta?.voiceCall);
    if (call) {
      const voiceCall = callTranscript(call);
      page.push({ id: row.id, clientId: row.clientId || '', role: row.role, title: '', createdAt: messageTimestamp(row.createdAt ?? call.startedAt),
        ...(voiceCall ? { voiceCall } : {}) });
      continue;
    }
    if (row.role === 'ask_user' || (row.role === 'user' && isAnsweredAsyncQuestionClientId(row.clientId))) {
      const receipt = row.role === 'ask_user' ? questionReceipt(decode(row.content)) : undefined;
      page.push({ id: row.id, clientId: row.clientId || '', role: row.role, createdAt: messageTimestamp(row.createdAt),
        title: receipt ? receipt.items.flatMap(item => [item.label, ...item.answers]).join('\n') : '',
        ...(receipt ? { questionHistory: receipt } : {}) });
      continue;
    }
    if (row.role === 'error') {
      const parsed = decode(row.content);
      const rawError = typeof parsed?.message === 'string' ? parsed.message : body(row.content);
      const errorReason = typeof parsed?.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : undefined;
      page.push({ id: row.id, clientId: row.clientId || '', role: 'error', createdAt: messageTimestamp(row.createdAt),
        title: rawError || 'error', rawError: rawError || '', ...(errorReason ? { errorReason } : {}) });
      continue;
    }
    let title, detail;
    const content = decode(row.content);
    const compactedToolResult = row.role === 'tool_result' ? parseToolResultCompactionMarker(content) : null;
    if (row.role === 'permission' || row.role === 'tool_use' || row.role === 'tool_result') {
      const data = content;
      if (row.role === 'permission') title = data?.title || data?.toolName || '操作审批';
      if (row.role === 'tool_use') {
        title = data?.toolName || data?.name || row.toolName || '调用';
        detail = [data?.input?.description, data?.input?.command, data?.input?.file_path, data?.input?.path]
          .filter(v => typeof v === 'string' && v).join('\n').slice(0, 8192);
      }
      if (row.role === 'tool_result') {
        title = compactedToolResult
          ? `完整工具输出已释放（原始大小 ${formatToolResultCompactionBytes(compactedToolResult.originalBytes)}）`
          : body(data) || body(data?.content) || (typeof data?.result === 'string' && data.result) || data?.output
            || (typeof data?.preview === 'string' && data.preview) || '工具已返回';
      }
    }
    const toolKey = row.toolUseId || content?.toolUseId || content?.tool_use_id || content?.id;
    const planSource = row.role === 'tool_use' && isAgentPlanToolName(title) ? {
      role: 'tool_use', toolUseId: toolKey, toolName: title, toolInput: row.toolInput ?? content?.input,
      clientId: row.clientId || row.id, createdAt: messageTimestamp(row.createdAt),
      parentToolUseId: row.parentToolUseId ?? row.agentMeta?.parentToolUseId ?? row.agentMeta?.parent_tool_use_id,
      agentMeta: row.agentMeta?.parentUuid ? { parentUuid: row.agentMeta.parentUuid } : undefined,
      terminalPlanSnapshot: row.terminalPlanSnapshot ?? content?.terminalPlanSnapshot,
      turnCompleted: row.turnCompleted ?? content?.turnCompleted,
    } : undefined;
    const media = [];
    for (const kind of ['images', 'files']) {
      for (const file of Array.isArray(content?.[kind]) ? content[kind] : []) {
        if (!file || typeof file !== 'object') continue;
        const image = kind === 'images';
        const mime = file.mimeType || file.type || (image ? 'image/png' : '');
        const path = (image ? file.url || file.path : file.path || file.url) || (image && file.base64 ? 'data:' + mime + ';base64,' + file.base64 : '');
        if (image && !path) continue;
        const previewPath = historyFileReference(path, task, viewer);
        media.push({ image, ...(file.annotated === true ? { annotated:true } : {}), ...(previewPath ? { previewPath } : {}), ...(file.sha256 ? { sha256: file.sha256 } : {}), path: typeof path === 'string' ? path : '', name: (image ? file.originalName || file.name : file.name || file.originalName) || (image ? '图片' : '文件'),
          size: Number(file.size) || 0, mimeType: mime });
      }
    }
    const text = body(row.content);
    const messageText = row.role === 'user' && isAsyncQuestionReplyClientId(row.clientId) ? asyncQuestionReplyDisplayText(text) : text;
    const editContent = typeof row.content === 'string' && (content === null || typeof content !== 'object') ? row.content : content;
    const realUser = row.role === 'user' && !row.agentMeta?.autoResume && !row.systemCardType &&
      !row.agentMeta?.parentUuid && !isAnsweredAsyncQuestionClientId(row.clientId) && !isSyntheticTriggerText(messageText);
    const source = realUser ? editSource(editContent, media) : undefined;
    if (source && source.text === (media.length ? content?.text || '' : messageText)) delete source.text;
    const emptyText = !row.systemCardType && !row.toolName && !media.length &&
      ((row.role === 'assistant' && emptyTextContent(row.content)) || (row.role === 'thinking' && emptyTextContent(content)));
    const automationOrigin = row.role === 'user' ? readAutomationOrigin(row) : undefined;
    const questionImages = row.role === 'tool_result' ? questionToolImageRefs(row.content) : undefined;
    page.push({ createdAt: messageTimestamp(row.createdAt), turnCompleted: row.agentMeta?.turnCompleted === true,
      ...(row.role === 'tool_use' ? { workInput: row.toolInput ?? content?.input, workLabels: toolLabels(row, content, title) } : {}),
      ...(questionImages?.length ? { questionImages } : {}),
      ...(row.role === 'tool_result' && (content?.isError === true || content?.is_error === true || compactedToolResult?.diagnostics?.isError === true || content?.diagnostics?.isError === true) ? { toolFailed: true } : {}),
      ...(row.role === 'tool_result' && row.agentMeta?.toolResultIsError === false ? { toolSucceeded: true } : {}),
      ...(['tool_use','tool_result'].includes(row.role) ? { toolKey } : {}),
      ...(planSource ? { planSource } : {}),
      ...(row.role === 'user' && !isPlanUserBoundary(row) ? { planBoundary: false } : {}),
      ...(row.role === 'tool_use' && title === 'Agent' && isAgentTaskToolCall(title, { acp:row.acp, mcpToolName:row.mcpToolName, content }) ? { agentCall:true, agentType:content?.input?.subagent_type,
        agentDescription:content?.input?.description, agentStatus:normalizeAgentTaskTerminalStatus(row.agentMeta?.agentTaskStatus) } : {}),
      ...(row.agentMeta?.parentUuid ? { nested: true, parentTool: row.agentMeta.parentUuid } : {}),
      ...(row.role === 'thinking' && Number.isFinite(content?.durationMs) ? { thinkingMs: Math.max(0, content.durationMs) } : {}),
      ...(row.systemCardType ? { systemCard: row.systemCardType } : {}),
      ...(row.agentMeta?.assistantPhase === 'commentary' ? { commentary: true } : {}),
      ...(row.agentMeta?.failedSamplingAttempt ? { failedSampling: true } : {}),
      ...(isSteerUserRow(row) ? { steer: true } : {}), ...(isContinuationMessage(row) ? { continuation: true } : {}),
      ...(automationOrigin ? { automationOrigin } : {}),
      ...(row.role === 'user' ? { realUser, editSource: source, ownBubble: !row.systemCardType && isOwnUserBubble({
      sharedAuthorName: sharedTaskAuthorName(row.agentMeta), sharedAuthorAccountId: sharedTaskAuthorAccountId(row.agentMeta)
    }, viewer) } : {}), ...messageMetadata(row, content, messageText, media.length > 0), ...(detail ? { detail } : {}), ...(media.length ? { media, messageText: content.text || '' } : {}), id: row.id, clientId: row.clientId || '', role: row.role || '',
      title: emptyText || (row.role === 'thinking' && content?.isRedacted) ? '' : (typeof title === 'string' && title) || messageText || row.toolName || '暂不支持显示此消息' });
  }
  return page.reverse();
}

export function mergePage(current, page, older, full) {
  if (older) {
    const ids = new Set(current.map(r => r.id));
    return [...page.filter(r => !ids.has(r.id)), ...current];
  }
  const index = full && page.length ? current.findIndex(r => r.id === page[0].id) : -1;
  return index > 0 ? [...current.slice(0, index), ...page] : page;
}

export function questionField(q, saved) {
  const answer = saved || '', skipped = saved === null;
  const { selectedLabels, customInput } = selectionFromAnswer(q, answer);
  const valid = !askAnswerError(q, answer) && (skipped || !!q.answerConstraints || (!!answer.trim() && answer !== '[]'));
  return { key: answerKey(q), valid, label: q.question, header: q.header, multi: !!q.multiSelect, free: !q.answerConstraints?.choices,
    skipped, skippable: !askAnswerError(q, ''), value: customInput, options: askQuestionOptions(q).map(opt => ({
      label: opt.label, detail: opt.description || '', preview: opt.preview, selected: selectedLabels.has(opt.label)
    })) };
}

export function presentCards(entries, edits, revisions) {
  return entries.flatMap(({ request: r, persistId }) => {
    if (!r?.requestId) return [];
    const result = { id: r.requestId, revision: revisions.get(r.requestId) || 0, kind: r.kind, title: '', detail: '', questions: [] };
    if (r.kind === 'permission') {
      const p = buildPermissionReviewPresentation(r);
      result.title = p.title || r.toolName || '操作审批';
      result.approvalKey = approvalKey(r);
      result.risk = p.riskSummary || '';
      result.code = p.code || '';
      result.detail = [p.sourceDescription, p.description].filter(Boolean).join('\n');
    } else if (r.kind === 'plan_review') {
      result.title = '审核计划';
      result.detail = r.plan || '';
    } else if (r.kind === 'ask_user_question') {
      let complete = true;
      const questions = normalizeAskQuestions(r.questions);
      result.persistId = persistId;
      result.closable = r.delivery === 'async' || questions.length === 0;
      result.formIdentity = JSON.stringify(questions);
      result.questions = questions.map(q => {
        const key = answerKey(q);
        const field = questionField(q, edits.get(r.requestId)?.get(key));
        if (!field.valid) complete = false;
        return field;
      });
      result.complete = complete && result.questions.length > 0;
    } else { result.title = '请在电脑上处理此请求'; }
    return [result];
  });
}

export function questionAnswer(request, edits, key, value, select) {
  const q = normalizeAskQuestions(request.questions).find(q => answerKey(q) === key);
  if (!q) return;
  if (value === null) {
    if (!askAnswerError(q, '')) edits.set(key, null);
    return;
  }
  if (q.multiSelect) {
    const { selectedLabels, customInput } = selectionFromAnswer(q, edits.get(key));
    if (select) {
      if (selectedLabels.has(value)) selectedLabels.delete(value); else selectedLabels.add(value);
    }
    value = encodeMultiSelectAnswer(askQuestionOptions(q), selectedLabels, select ? customInput : value);
  }
  edits.set(key, value);
}

export function decisionFor(request, edits, choice) {
  if (request.kind === 'ask_user_question' && choice === 'close' &&
      (request.delivery === 'async' || !normalizeAskQuestions(request.questions).length)) {
    return { kind: request.kind, answers: {} };
  }
  if (request.kind === 'ask_user_question' && choice === 'answer') {
    const answers = Object.create(null);
    const skippedKeys = [];
    const questions = normalizeAskQuestions(request.questions);
    if (!questions.length) throw new Error('请在电脑上查看问题');
    for (const q of questions) {
      const key = answerKey(q);
      const saved = edits?.get(key);
      const value = saved || '';
      if (askAnswerError(q, value) || (saved !== null && !q.answerConstraints && (!value.trim() || (q.multiSelect && value === '[]')))) {
        throw new Error('请检查回答：' + q.question);
      }
      answers[key] = value;
      if (saved === null) skippedKeys.push(key);
    }
    return { kind: request.kind, answers, ...(skippedKeys.length ? { skippedKeys } : {}) };
  }
  if (['permission', 'plan_review'].includes(request.kind) && ['allow', 'deny'].includes(choice)) {
    return { kind: request.kind, behavior: choice };
  }
  throw new Error('请在电脑上处理此请求');
}

export function messageBlocks(text, components = false) {
  if (components && text.includes('cindy-ui')) {
    return splitRichAnswer(text).flatMap(part => part.kind === 'rich' ? [{kind:'rich',text:part.source,complete:part.complete,key:part.key}] : messageBlocks(part.source));
  }
  const blocks = [];
  let fence = null, lines = [];
  function flush(kind) {
    if (lines.length) blocks.push({ kind, text: lines.join('\n') });
    lines = [];
  }
  const source = text.split('\n');
  const cells = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(s => s.trim().replace(/\\\|/g, '|'));
  for (let i = 0; i < source.length; i++) {
    const line = source[i];
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker && (!fence || (marker[1][0] === fence[0] && marker[1].length >= fence.length))) {
      flush(fence ? 'code' : 'text'); fence = fence ? null : marker[1]; continue;
    }
    if (fence) { lines.push(line); continue; }
    if (line.includes('|') && source[i + 1]?.includes('|') && cells(source[i + 1]).every(s => /^:?-{3,}:?$/.test(s))) {
      flush('text');
      const rows = [cells(line)]; i++;
      while (i + 1 < source.length && source[i + 1].includes('|') && source[i + 1].trim()) rows.push(cells(source[++i]));
      blocks.push({ kind: 'table', rows, text: rows.map(row => row.join('\t')).join('\n') }); continue;
    }
    if (/^\s*>/.test(line)) {
      flush('text');
      const quote = [line.replace(/^\s*>\s?/, '')];
      while (i + 1 < source.length && /^\s*>/.test(source[i + 1])) quote.push(source[++i].replace(/^\s*>\s?/, ''));
      blocks.push({ kind: 'quote', text: quote.join('\n') }); continue;
    }
    const heading = /^(#{1,6})\s+(.+)/.exec(line);
    if (heading) { flush('text'); blocks.push({ kind: 'heading', text: heading[2] }); }
    else if (!line.trim()) flush('text');
    else lines.push(line.replace(/^\s*[-*+]\s+/, '• '));
  }
  flush(fence ? 'code' : 'text');
  return blocks;
}
export function messageSpans(text, files = false) {
  const spans = [];
  const addPlain = value => {
    let from = 0;
    if (files) {
      for (let hit; (hit = findBareFilePathMatch(value, from)); from = hit.end) {
        if (hit.index > from) spans.push({text:value.slice(from,hit.index)});
        const candidate = classifyChatPathLinkTarget(hit.value);
        spans.push({text:hit.value,url:candidate && !candidate.ambiguousShape ? hit.value : undefined});
      }
    }
    if (from < value.length) spans.push({text:value.slice(from)});
  };
  const tokens = /\[([^\]\n]+)\]\((<[^>\n]+>|[^\s)]+)\)|(https?:\/\/[^\s<>]+)|\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;
  let end = 0;
  for (const m of text.matchAll(tokens)) {
    if (m.index > end) addPlain(text.slice(end,m.index));
    const inline = files && m[5] && classifyInlineCodePathCandidate(m[5]);
    const url = (m[2] || m[3] || (inline && !inline.ambiguousShape ? m[5] : '')).replace(/^<|>$/g, '');
    const file = files && !!url && classifyChatPathLinkTarget(url);
    spans.push({ text: m[1] || m[3] || m[4] || m[5], url: /^https?:\/\//i.test(url) || file ? url : undefined, bold: !!m[4], code: !!m[5] });
    end = m.index + m[0].length;
  }
  if (end < text.length) addPlain(text.slice(end));
  return spans;
}
