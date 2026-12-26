import { describe, expect, it } from 'vitest';
import { projectAnswersOnly, projectDensityTimeline } from '../components/chat/answersOnlyProjection';
import { botProcessItems, buildRenderItems, groupWorkRuns } from '../components/chat/MessageStream';
import { appendPendingQueueItems, isPendingQueueEntryRetainedInDensity } from '../components/chat/pendingQueueItems';
import type { MessageRenderItem, RenderItem } from '../components/chat/messageWorkGroups';
import type { ChatMessage } from '../lib/makerChatStore';
import { latestSettledAssistantMs, tailReplyClientIds } from '../features/bots/botConversationPresentation';

function row(clientId: string, role: ChatMessage['role'], fields: Partial<ChatMessage> = {}): MessageRenderItem {
  return { type: 'message', key: clientId, message: { clientId, role, content: clientId, ...fields } };
}

const question = row('question', 'user');
const reply = row('reply', 'assistant', { replyToClientId: 'question', turnCompleted: true });
const internal = row('internal', 'user', { automationOrigin: { kind: 'session' } });
const receipt = row('receipt', 'assistant', { replyToClientId: 'internal', turnCompleted: true });

describe('answers-only timeline', () => {
  it('removes seven letters, their responses and work rows without replacing them with placeholders', () => {
    const items: RenderItem[] = [question, reply];
    for (let i = 0; i < 7; i++) {
      items.push(
        row('task-' + i, 'user', { automationOrigin: { kind: 'session' } }),
        { type: 'work_group', key: 'group-' + i, children: [], isStreaming: false },
        row('receipt-' + i, 'assistant', { turnCompleted: true }),
      );
    }
    expect(projectAnswersOnly(items, false)).toEqual([question, reply]);
    expect(items).toHaveLength(23);
  });

  it('keeps real steers and the final answer when a machine reply arrives during a user turn', () => {
    const steer = row('steer', 'user', { delivery: 'steer' });
    const machine = { ...internal, message: { ...internal.message, delivery: 'steer' as const } };
    const result = projectAnswersOnly([question, machine, steer, receipt, reply], false);
    expect(result).toEqual([question, steer, reply]);
  });

  it('does not hide a human interruption and its answer inside a background turn', () => {
    const steer = row('steer', 'user', { delivery: 'steer' });
    const answer = row('answer', 'assistant', { replyToClientId: 'steer', assistantPhase: 'final_answer' });
    expect(projectAnswersOnly([internal, steer, receipt, answer], false)).toEqual([steer, answer]);
  });

  it('does not leak queued letters or progress into a streaming answer', () => {
    const answer = row('answer', 'assistant', { assistantPhase: 'final_answer', isStreaming: true });
    const queued = { ...question, pending: true as const };
    const items: RenderItem[] = [
      row('in progress', 'assistant', { assistantPhase: 'commentary' }),
      row('reasoning', 'thinking'),
      row('partial', 'assistant', { isStreaming: true }),
      answer,
      { ...internal, pending: true },
      queued,
    ];
    expect(projectAnswersOnly(items, true)).toEqual([answer, queued]);
  });

  it('restores a final linked to the original task after a human steers that turn', () => {
    const steer = row('steer', 'user', { delivery: 'steer' });
    const final = row('final', 'assistant', { replyToClientId: 'internal', assistantPhase: 'final_answer' });
    expect(projectAnswersOnly([internal, steer, final], false)).toEqual([steer, final]);
    expect(projectAnswersOnly([internal, final], false)).toEqual([]);
    const direct = row('direct', 'assistant', { replyToClientId: 'steer', turnCompleted: true });
    expect(projectAnswersOnly([internal, steer, final, direct], false)).toEqual([steer, direct]);
  });

  it('keeps confirmations during internal turns and preserves text resembling an internal label', () => {
    const confirmation = row('confirm', 'ask_user', { askUserStatus: 'pending' });
    const human = row('human', 'user', { content: '[scheduler]' });
    const scheduled = row('schedule', 'user', { automationOrigin: { kind: 'scheduler' } });
    expect(projectAnswersOnly([scheduled, confirmation, receipt, human], false)).toEqual([confirmation, human]);
  });

  it('uses the last unmarked answer for older completed history and leaves the live tail unresolved', () => {
    const history = row('history', 'assistant');
    const items = [question, row('progress', 'assistant'), history, internal, receipt, row('latest', 'user')];
    expect(projectAnswersOnly([...items, row('live', 'assistant')], true)).toEqual([question, history, items.at(-1)]);
  });

  it('keeps an unmarked answer before later confirmations and queued questions', () => {
    const answer = row('answer', 'assistant');
    const confirmation = row('confirm', 'ask_user', { askUserStatus: 'pending' });
    const queued = { ...row('next', 'user'), pending: true as const };
    const items = [question, answer, confirmation, queued];
    expect(projectAnswersOnly(items, false)).toEqual(items);
    expect(projectAnswersOnly(items, true)).toEqual([question, confirmation, queued]);
  });

  it('leaves the original assistant metadata intact when hiding task attachments', () => {
    const botStartedTasks = [{ sessionId: 'task', title: 'task', created: true }];
    const answer = row('answer', 'assistant', { turnCompleted: true, botStartedTasks });
    expect(projectAnswersOnly([question, answer], false)).toEqual([question, row('answer', 'assistant', { turnCompleted: true })]);
    expect(answer.message.botStartedTasks).toBe(botStartedTasks);
  });
});

describe('standard density timeline', () => {
  it('hides machine letters and receipts but keeps work rows and personal turns', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const workRow = { type: 'work_group', key: 'group-0', children: [], isStreaming: false } as const as RenderItem;
    const items: RenderItem[] = [question, reply, internal, workRow, receipt];
    expect(projectDensityStandard(items, false)).toEqual([question, reply, workRow]);
  });

  it('keeps confirmations, risk prompts and personal steers in machine turns', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const confirmation = row('confirm', 'ask_user', { askUserStatus: 'pending' });
    const steer = row('steer', 'user', { delivery: 'steer' });
    const answer = row('answer', 'assistant', { replyToClientId: 'steer', assistantPhase: 'final_answer' });
    expect(projectDensityStandard([internal, confirmation, steer, answer, receipt], false)).toEqual(
      [confirmation, steer, answer],
    );
  });

  it('keeps everything except machine-turn assistant bubbles in detailed-equivalent input', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const personal = row('p-reply', 'assistant', { replyToClientId: 'question' });
    const items: RenderItem[] = [question, personal];
    expect(projectDensityStandard(items, true)).toEqual(items);
  });
});

describe('density tiers vs codex review findings', () => {
  it('keeps the personal final answer when a machine steer is injected into a user turn', async () => {
    const { projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const machineSteer = row('machine-steer', 'user', { automationOrigin: { kind: 'session' }, delivery: 'steer' });
    const final = row('final', 'assistant', { replyToClientId: 'machine-steer', assistantPhase: 'final_answer' });
    expect(projectAnswersOnly([question, machineSteer, final], false)).toEqual([question, final]);
  });

  it('does not let the injected machine steer receipt bubble surface as a reply', async () => {
    const { projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const machineSteer = row('machine-steer', 'user', { automationOrigin: { kind: 'session' }, delivery: 'steer' });
    const noise = row('noise', 'assistant', { replyToClientId: 'machine-steer', assistantPhase: 'commentary' });
    expect(projectAnswersOnly([question, machineSteer, noise, reply], false)).toEqual([question, reply]);
  });

  it('keeps generated deliverables and interactive app cards of personal turns', async () => {
    const { projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const files = { type: 'generated_files', key: 'gen-1', files: [], turnStartMs: 1, turnEndMs: 2, turnSealed: true } as const as RenderItem;
    const appCard = row('app', 'assistant', { systemCardType: 'mcp-app', turnCompleted: true });
    const result = projectAnswersOnly([question, reply, files, appCard], false);
    expect(result).toEqual([question, reply, files, appCard]);
  });

  it('hides deliverable rows produced inside machine turns', async () => {
    const { projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const files = { type: 'generated_files', key: 'gen-1', files: [], turnStartMs: 1, turnEndMs: 2, turnSealed: true } as const as RenderItem;
    expect(projectAnswersOnly([internal, receipt, files], false)).toEqual([]);
  });
});

describe('queue and streaming edge cases across densities', () => {
  it('minimal: machine receipts never flash while the final answer is still streaming', async () => {
    const { projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const streaming = row('live', 'assistant', { replyToClientId: 'question', assistantPhase: 'final_answer', isStreaming: true });
    const items: RenderItem[] = [question, internal, receipt, streaming];
    expect(projectAnswersOnly(items, true)).toEqual([question, streaming]);
  });

  it('minimal: reload of a finished history keeps the same rows as the live tail', async () => {
    const { projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const items: RenderItem[] = [question, reply, internal, receipt];
    expect(projectAnswersOnly(items, false)).toEqual([question, reply]);
    expect(projectAnswersOnly(items, true)).toEqual([question, reply]);
  });

  it('standard: consecutive human follow-ups and steers keep their full thread', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const followUp = row('follow', 'user');
    const followReply = row('follow-reply', 'assistant', { replyToClientId: 'follow', turnCompleted: true });
    const items: RenderItem[] = [question, reply, followUp, followReply];
    expect(projectDensityStandard(items, false)).toEqual(items);
  });

  it('minimal: consecutive human questions and machine letters interleaved keep only the human thread', async () => {
    const { projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const q2 = row('q2', 'user');
    const a2 = row('a2', 'assistant', { replyToClientId: 'q2', assistantPhase: 'final_answer' });
    const items: RenderItem[] = [question, reply, internal, receipt, q2, a2, internal, receipt];
    expect(projectAnswersOnly(items, false)).toEqual([question, reply, q2, a2]);
  });

  it('detailed tier is the untouched timeline by construction', async () => {
    const { projectDensityStandard, projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const items: RenderItem[] = [question, reply, internal, receipt];
    expect(projectDensityStandard(items, false)).not.toEqual(items);
    expect(projectAnswersOnly(items, false)).not.toEqual(items);
  });

  it('preserves owner IM requests and voice handoffs while hiding non-owner IM turns', async () => {
    const { projectDensityStandard, projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const imQuestion = row('im-q', 'user', { hookSource: { im: 'feishu', origin: { sender: { isOwner: true } } } });
    const imAnswer = row('im-a', 'assistant', { replyToClientId: 'im-q', turnCompleted: true });
    const voiceQuestion = row('voice-q', 'user', { systemCardType: 'voice-call-task' });
    const voiceAnswer = row('voice-a', 'assistant', { replyToClientId: 'voice-q', turnCompleted: true });
    const guestQuestion = row('guest-q', 'user', { hookSource: { im: 'feishu', origin: { sender: { isOwner: false } } } });
    const guestAnswer = row('guest-a', 'assistant', { replyToClientId: 'guest-q', turnCompleted: true });
    const items: RenderItem[] = [imQuestion, imAnswer, voiceQuestion, voiceAnswer, guestQuestion, guestAnswer];
    expect(projectDensityStandard(items, false)).toEqual([imQuestion, imAnswer, voiceQuestion, voiceAnswer]);
    expect(projectAnswersOnly(items, false)).toEqual([imQuestion, imAnswer, voiceQuestion, voiceAnswer]);
  });

  it('preserves personal turn answers after bot-authorization-resume continuations', async () => {
    const { projectDensityStandard, projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const authCard = row('auth-card', 'assistant', { systemCardType: 'bot-authorization' });
    const authResume = row('bot-authorization-resume:card-1', 'user', { isSyntheticTrigger: true });
    const resumedAnswer = row('resumed-a', 'assistant', { replyToClientId: 'bot-authorization-resume:card-1', turnCompleted: true });
    const items: RenderItem[] = [question, authCard, authResume, resumedAnswer];
    expect(projectDensityStandard(items, false)).toEqual([question, authCard, resumedAnswer]);
    expect(projectAnswersOnly(items, false)).toEqual([question, authCard, resumedAnswer]);
  });

  it('retains explicitly requested command-result cards in minimal density', async () => {
    const { projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const helpCard = row('help-1', 'assistant', { systemCardType: 'help' });
    const contextCard = row('ctx-1', 'assistant', { systemCardType: 'context' });
    const cmdCard = row('cmd-1', 'assistant', { systemCardType: 'cmd' });
    const autoResume = row('ar-1', 'assistant', { systemCardType: 'auto-resume' });
    const items: RenderItem[] = [question, helpCard, contextCard, cmdCard, autoResume];
    expect(projectAnswersOnly(items, false)).toEqual([question, helpCard, contextCard, cmdCard]);
  });
});

describe('codex review follow-ups', () => {
  it('preserves personal answers resumed by input-handoff and background-wake continuations', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const handoff = row('input-handoff-result:req-1', 'user', {
      isSyntheticTrigger: true,
      systemCardType: 'input-handoff',
      content: '',
    });
    const handoffAnswer = row('handoff-a', 'assistant', {
      replyToClientId: 'input-handoff-result:req-1',
      turnCompleted: true,
    });
    const background = row('remote-exec-bg:job-1', 'user', {
      isSyntheticTrigger: true,
      content: '',
      succeededBackgroundCommandIds: 'job-1',
    });
    const backgroundAnswer = row('bg-a', 'assistant', {
      replyToClientId: 'remote-exec-bg:job-1',
      turnCompleted: true,
    });
    const items: RenderItem[] = [question, handoff, handoffAnswer, background, backgroundAnswer];
    expect(projectDensityStandard(items, false)).toEqual([question, handoffAnswer, backgroundAnswer]);
    expect(projectAnswersOnly(items, false)).toEqual([question, handoffAnswer, backgroundAnswer]);
  });

  it('keeps synthetic continuations hidden when they follow a machine turn', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const handoff = row('input-handoff-result:req-1', 'user', {
      isSyntheticTrigger: true,
      systemCardType: 'input-handoff',
      content: '',
    });
    const handoffAnswer = row('handoff-a', 'assistant', {
      replyToClientId: 'input-handoff-result:req-1',
      turnCompleted: true,
    });
    const background = row('remote-exec-bg:job-1', 'user', { isSyntheticTrigger: true, content: '' });
    const backgroundAnswer = row('bg-a', 'assistant', {
      replyToClientId: 'remote-exec-bg:job-1',
      turnCompleted: true,
    });
    const items: RenderItem[] = [internal, receipt, handoff, handoffAnswer, background, backgroundAnswer];
    expect(projectDensityStandard(items, false)).toEqual([]);
    expect(projectAnswersOnly(items, false)).toEqual([]);
  });

  it('retains user-facing ghost tool cards for personal turns in minimal density', () => {
    const ghostCard: RenderItem = {
      type: 'ghost_card',
      key: 'ghostcard-call-1',
      callId: 'call-1',
      ghostId: 'mail',
      tool: 'draft_mail',
      toolCall: row('call-1', 'tool_use').message,
      settled: true,
      html: '<button>Send</button>',
      placement: 'inline',
      ghostCardPlacement: 'inline',
    };
    expect(projectAnswersOnly([question, ghostCard, reply], false)).toEqual([question, ghostCard, reply]);
    expect(projectAnswersOnly([internal, ghostCard, receipt], false)).toEqual([]);
  });

  it('groups raw machine work before standard density removes top-level machine messages', () => {
    const messages: ChatMessage[] = [
      {
        clientId: 'machine-input',
        role: 'user',
        content: 'continue',
        isStreaming: false,
        automationOrigin: { kind: 'session' },
      },
      {
        clientId: 'machine-thinking',
        role: 'thinking',
        content: 'checking',
        isStreaming: false,
        thinkingDurationMs: 1000,
      },
      {
        clientId: 'machine-reply',
        role: 'assistant',
        content: 'Task finished',
        isStreaming: false,
        replyToClientId: 'machine-input',
        turnCompleted: true,
      },
    ];
    const raw = buildRenderItems(messages).items;
    expect(raw.map((item) => item.type)).toEqual(['message', 'message', 'message']);
    const result = projectDensityTimeline(raw, 'standard', false, (items) => groupWorkRuns(items, false));
    expect(result.map((item) => item.type)).toEqual(['work_group']);
  });
});

function toolRow(key: string): RenderItem {
  const call = row(`call-${key}`, 'tool_use', { createdAt: '2026-01-01T00:00:02.000Z' });
  return {
    type: 'tool_segment',
    key,
    toolCalls: [call.message],
    resultMap: new Map([[call.message.clientId, 'ok']]),
    resultTsMap: new Map(),
    settledIds: new Set([call.message.clientId]),
  };
}

function collectClientIds(items: readonly RenderItem[]): string[] {
  return items.flatMap((item) => {
    if (item.type === 'message') return [item.message.clientId];
    if (item.type === 'work_group') return collectClientIds(item.children);
    return [];
  });
}

describe('shared task guest redaction', () => {
  it('keeps privacy-redacted explicit deliveries visible across both densities', async () => {
    const { projectDensityStandard, projectAnswersOnly } = await import('../components/chat/answersOnlyProjection');
    const explicit = row('explicit', 'assistant', {
      replyToClientId: 'internal',
      explicitDelivery: true,
      assistantPhase: 'final_answer',
      turnCompleted: true,
    });
    const silent = row('silent', 'assistant', {
      replyToClientId: 'internal',
      turnCompleted: true,
    });
    const items: RenderItem[] = [internal, receipt, explicit, silent];
    expect(projectAnswersOnly(items, false)).toEqual([explicit]);
    expect(projectDensityStandard(items, false)).toEqual([explicit]);
  });
});

describe('latest codex review findings', () => {
  it('treats answered async question inputs as continuations of the personal turn', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const asyncAnswer = row('question-reply:answered:q1:digest', 'user', {
      isSyntheticTrigger: true,
      content: '',
    });
    const resumed = row('resumed', 'assistant', {
      replyToClientId: asyncAnswer.message.clientId,
      assistantPhase: 'final_answer',
      turnCompleted: true,
    });
    const items: RenderItem[] = [question, asyncAnswer, resumed];
    expect(projectAnswersOnly(items, false)).toEqual([question, resumed]);
    expect(projectDensityStandard(items, false)).toEqual([question, resumed]);
  });

  it('keeps answered async question continuations hidden after a machine turn', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const asyncAnswer = row('question-reply:answered:q1:digest', 'user', {
      isSyntheticTrigger: true,
      content: '',
    });
    const resumed = row('resumed', 'assistant', {
      replyToClientId: asyncAnswer.message.clientId,
      turnCompleted: true,
    });
    const items: RenderItem[] = [internal, receipt, asyncAnswer, resumed];
    expect(projectAnswersOnly(items, false)).toEqual([]);
    expect(projectDensityStandard(items, false)).toEqual([]);
  });

  it('retains the complete contiguous personal answer run before its terminal block', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const part1 = row('answer-part-1', 'assistant', { replyToClientId: 'question', content: 'part 1' });
    const part2 = row('answer-part-2', 'assistant', {
      replyToClientId: 'question',
      content: 'part 2',
      turnCompleted: true,
    });
    const items: RenderItem[] = [question, part1, part2];
    expect(projectAnswersOnly(items, false)).toEqual([question, part1, part2]);
    expect(projectDensityStandard(items, false)).toEqual([question, part1, part2]);
  });

  it('drops unmarked progress separated from the final block by work', () => {
    const progress = row('progress', 'assistant', { replyToClientId: 'question', content: 'working' });
    const final = row('final', 'assistant', {
      replyToClientId: 'question',
      content: 'done',
      assistantPhase: 'final_answer',
    });
    expect(projectAnswersOnly([question, progress, toolRow('tool-1'), final], false)).toEqual([question, final]);
  });

  it('minimal retains grouped outline replies from both raw and outline-backed timelines', () => {
    const replyA = row('reply-a', 'assistant', { replyToClientId: 'question', content: 'part A', turnCompleted: true });
    const replyB = row('reply-b', 'assistant', { replyToClientId: 'question', content: 'part B', turnCompleted: true });
    const raw: RenderItem[] = [question, replyA, toolRow('tool-1'), replyB];
    const outline = groupWorkRuns(raw, false);
    expect(outline.some((item) => item.type === 'work_group')).toBe(true);
    expect(projectAnswersOnly(raw, false)).toEqual([question, replyA, replyB]);
    expect(projectAnswersOnly(outline, false)).toEqual([question, replyA, replyB]);
  });

  it('standard lifts personal replies before filtering in raw and outline-backed timelines', () => {
    const replyA = row('reply-a', 'assistant', { replyToClientId: 'question', content: 'part A', turnCompleted: true });
    const replyB = row('reply-b', 'assistant', { replyToClientId: 'question', content: 'part B', turnCompleted: true });
    const raw: RenderItem[] = [question, replyA, toolRow('tool-1'), replyB];
    const outline = groupWorkRuns(raw, false);
    for (const source of [raw, outline]) {
      const result = projectDensityTimeline(source, 'standard', false, (items) => groupWorkRuns(items, false));
      expect(result.flatMap((item) => item.type === 'message' ? [item.message.clientId] : [])).toEqual([
        'question', 'reply-a', 'reply-b',
      ]);
      expect(result.some((item) => item.type === 'work_group')).toBe(true);
    }
  });

  it('minimal retains rich or explicitly delivered commentary answers in raw and outline timelines', async () => {
    const body = '```cindy-ui\n' + JSON.stringify({ seq: 1, op: 'create', id: 'heading', kind: 'heading', props: { text: 'Result' } }) + '\n';
    const progress = row('progress', 'assistant', {
      replyToClientId: 'question', content: 'Working', assistantPhase: 'commentary',
    });
    const richStreaming = row('rich-streaming', 'assistant', {
      replyToClientId: 'question', content: body, assistantPhase: 'commentary', isStreaming: true,
    });
    const richDone = row('rich', 'assistant', {
      replyToClientId: 'question', content: body, assistantPhase: 'commentary', turnCompleted: true,
    });
    const explicit = row('explicit', 'assistant', {
      replyToClientId: 'question', content: 'Answer', assistantPhase: 'commentary', explicitDelivery: true, isStreaming: true,
    });
    const items: RenderItem[] = [question, progress, richStreaming, richDone, explicit];
    const outline = groupWorkRuns(items, false);
    for (const source of [items, outline]) {
      expect(projectAnswersOnly(source, true)).toEqual([question, richStreaming, richDone, explicit]);
      expect(projectAnswersOnly(source, false)).toEqual([question, richStreaming, richDone, explicit]);
    }
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    expect(projectDensityStandard(items, false)).toEqual(items);
  });

  it('retains held or recovery pending queue rows through density projections while hiding ordinary machine rows', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const heldMessage: ChatMessage = {
      clientId: 'held', role: 'user', content: 'held task', automationOrigin: { kind: 'session' }, pendingQueueRetained: true,
    };
    const ordinaryMessage: ChatMessage = {
      clientId: 'ordinary', role: 'user', content: 'ordinary task', automationOrigin: { kind: 'session' },
    };
    const raw = appendPendingQueueItems(
      [question, reply],
      [heldMessage, ordinaryMessage],
      [question.message, reply.message],
    );
    const outline = groupWorkRuns(raw, false);
    const heldRow = { type: 'message', key: 'msg-held', message: heldMessage, pending: true };
    for (const source of [raw, outline]) {
      expect(projectAnswersOnly(source, false)).toEqual([question, reply, heldRow]);
      const projected = projectDensityTimeline(source, 'standard', false, (rows) => groupWorkRuns(rows, false));
      expect(collectClientIds(projected)).toEqual(['question', 'reply', 'held']);
      expect(projectDensityStandard(source, false).some(
        (item) => item.type === 'message' && item.message.clientId === 'held' && item.pending === true,
      )).toBe(true);
    }
  });

  it('keeps the read watermark on the unfiltered detailed timeline for standard and minimal', () => {
    const machineInput = row('machine-input', 'user', {
      content: 'continue', automationOrigin: { kind: 'session' }, createdAt: '2026-01-01T00:00:02.000Z',
    });
    const machineReply = row('machine-reply', 'assistant', {
      replyToClientId: 'machine-input', content: 'Task finished', turnCompleted: true, createdAt: '2026-01-01T00:00:03.000Z',
    });
    const items: RenderItem[] = [question, reply, machineInput, machineReply];
    const outline = groupWorkRuns(items, false);
    for (const source of [items, outline]) {
      const minimal = projectAnswersOnly(source, false);
      const standard = projectDensityTimeline(source, 'standard', false, (rows) => groupWorkRuns(rows, false));
      expect(collectClientIds(minimal)).toEqual(['question', 'reply']);
      expect(collectClientIds(standard)).toEqual(['question', 'reply']);
      const detailed = botProcessItems(
        projectDensityTimeline(source, 'detailed', false, (rows) => groupWorkRuns(rows, false)),
        false,
        tailReplyClientIds([question.message, reply.message, machineInput.message, machineReply.message]),
      );
      expect(latestSettledAssistantMs(detailed)).toBe(Date.parse('2026-01-01T00:00:03.000Z'));
    }
  });

  it('standard filters nested machine receipts before botProcessItems can lift them', () => {
    const machineOld = row('machine-old', 'assistant', {
      replyToClientId: 'internal',
      content: 'old receipt',
      turnCompleted: true,
    });
    const machineLatest = row('machine-latest', 'assistant', {
      replyToClientId: 'internal',
      content: 'latest receipt',
      turnCompleted: true,
    });
    const rawMachine: RenderItem[] = [
      question,
      reply,
      internal,
      machineOld,
      toolRow('tool-1'),
      machineLatest,
    ];
    const outlineMachine = groupWorkRuns(rawMachine, false);
    const groupedOld = outlineMachine.some(
      (item) => item.type === 'work_group' && collectClientIds([item]).includes('machine-old'),
    );
    expect(groupedOld).toBe(true);
    for (const source of [rawMachine, outlineMachine]) {
      const projected = projectDensityTimeline(source, 'standard', false, (items) => groupWorkRuns(items, false));
      const presented = botProcessItems(projected, false);
      expect(collectClientIds(projected)).not.toContain('machine-old');
      expect(collectClientIds(presented)).not.toContain('machine-old');
      expect(collectClientIds(presented)).not.toContain('machine-latest');
      expect(collectClientIds(presented)).toContain('reply');
    }
  });

  it('keeps group-to-user private deliveries visible during a machine turn', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const privateDelivery = row('bot-group-private:group-lane:key-1', 'assistant', {
      content: 'Private update',
      sourceGroup: { groupId: 'g-1', name: 'Design' },
    });
    const machineStreaming = row('machine-live', 'assistant', {
      replyToClientId: 'internal',
      content: 'Working',
      isStreaming: true,
    });
    const items: RenderItem[] = [question, reply, internal, receipt, privateDelivery, machineStreaming];
    expect(projectAnswersOnly(items, true)).toEqual([question, reply, privateDelivery]);
    expect(projectDensityStandard(items, false)).toEqual([question, reply, privateDelivery]);
  });

  it('keeps MCP app submissions and their answers inside the originating personal turn', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const appInput = row('mcp-app-message:app-1', 'user', {
      content: 'submitted form',
      sourcePlugin: { pluginId: 'mcp-app:server-1', name: 'Form' },
    });
    const appAnswer = row('app-answer', 'assistant', {
      replyToClientId: 'mcp-app-message:app-1',
      assistantPhase: 'final_answer',
      turnCompleted: true,
    });
    const personal: RenderItem[] = [question, appInput, appAnswer];
    expect(projectAnswersOnly(personal, false)).toEqual([question, appAnswer]);
    expect(projectDensityStandard(personal, false)).toEqual([question, appAnswer]);
    const machine: RenderItem[] = [internal, receipt, appInput, appAnswer];
    expect(projectAnswersOnly(machine, false)).toEqual([]);
    expect(projectDensityStandard(machine, false)).toEqual([]);
  });
});

describe('eighth-round codex review findings', () => {
  it('preserves personal plugin relay turns owned by the user in both projections', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const ownerInput = row('owner-relay', 'user', {
      sourcePlugin: {
        pluginId: 'plugin-1',
        name: 'IM',
        relay: {
          platform: 'feishu',
          chatType: 'direct',
          sender: { id: 'u1', name: 'Owner', isOwner: true },
        },
      },
      hookSource: { im: 'feishu', userText: 'Hello', contentFormat: 'user-text', contextSnapshot: {} },
    });
    const ownerAnswer = row('owner-answer', 'assistant', {
      replyToClientId: 'owner-relay',
      turnCompleted: true,
    });
    const guestInput = row('guest-relay', 'user', {
      sourcePlugin: {
        pluginId: 'plugin-1',
        name: 'IM',
        relay: {
          platform: 'feishu',
          chatType: 'direct',
          sender: { id: 'u2', name: 'Guest', isOwner: false },
        },
      },
      hookSource: {
        im: 'feishu',
        userText: 'Hello',
        contentFormat: 'user-text',
        contextSnapshot: {},
        origin: { sender: { isOwner: false } },
      },
    });
    const guestAnswer = row('guest-answer', 'assistant', {
      replyToClientId: 'guest-relay',
      turnCompleted: true,
    });
    const items: RenderItem[] = [ownerInput, ownerAnswer, guestInput, guestAnswer];
    expect(projectAnswersOnly(items, false)).toEqual([ownerInput, ownerAnswer]);
    expect(projectDensityStandard(items, false)).toEqual([ownerInput, ownerAnswer]);
  });

  it('keeps unphased completed inherited replies in minimal density', async () => {
    const steer = row('machine-steer', 'user', {
      automationOrigin: { kind: 'session' },
      delivery: 'steer',
    });
    const progress = row('inherited-progress', 'assistant', {
      replyToClientId: 'machine-steer',
      content: 'Working',
      turnCompleted: false,
    });
    const final = row('inherited-final', 'assistant', {
      replyToClientId: 'machine-steer',
      content: 'Done',
      turnCompleted: true,
    });
    expect(projectAnswersOnly([question, steer, progress, final], false)).toEqual([question, final]);
  });

  it('preserves personal turns across review follow-up continuations', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const followUp = row('review-follow-up:run-1', 'user', { isSyntheticTrigger: true, content: '' });
    const followAnswer = row('review-follow-answer', 'assistant', {
      replyToClientId: 'review-follow-up:run-1',
      turnCompleted: true,
    });
    const personal: RenderItem[] = [question, reply, followUp, followAnswer];
    expect(projectAnswersOnly(personal, false)).toEqual([question, reply, followAnswer]);
    expect(projectDensityStandard(personal, false)).toEqual([question, reply, followAnswer]);
    const machine: RenderItem[] = [internal, receipt, followUp, followAnswer];
    expect(projectAnswersOnly(machine, false)).toEqual([]);
    expect(projectDensityStandard(machine, false)).toEqual([]);
  });

  it('keeps explicitly requested local command cards after machine activity', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const contextCard = row('ctx-local', 'assistant', {
      systemCardType: 'context',
      isLocalSystemCard: true,
    });
    const helpCard = row('help-local', 'assistant', {
      systemCardType: 'help',
      isLocalSystemCard: true,
    });
    const unrelatedCard = row('auto-local', 'assistant', {
      systemCardType: 'auto-resume',
      isLocalSystemCard: true,
    });
    const items: RenderItem[] = [internal, receipt, contextCard, helpCard, unrelatedCard];
    expect(projectAnswersOnly(items, false)).toEqual([contextCard, helpCard]);
    expect(projectDensityStandard(items, false)).toEqual([contextCard, helpCard]);
  });
});

describe('ninth-round codex review findings', () => {
  it('preserves personal ghost agent continuations and hides machine continuations in both densities', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const ghostInput = row('ghost-continue', 'user', {
      isSyntheticTrigger: true,
      isContinuationTrigger: true,
      content: '',
      sourcePlugin: { pluginId: 'mail', name: 'Mail' },
    });
    const ghostAnswer = row('ghost-answer', 'assistant', {
      replyToClientId: 'ghost-continue',
      turnCompleted: true,
    });
    const personal: RenderItem[] = [question, ghostInput, ghostAnswer];
    expect(projectAnswersOnly(personal, false)).toEqual([question, ghostAnswer]);
    expect(projectDensityStandard(personal, false)).toEqual([question, ghostAnswer]);
    const machine: RenderItem[] = [internal, receipt, ghostInput, ghostAnswer];
    expect(projectAnswersOnly(machine, false)).toEqual([]);
    expect(projectDensityStandard(machine, false)).toEqual([]);
  });

  it('keeps the actionable learn card while awaiting review and hides progress cards in minimal density', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const awaitingReview = row('learn-review', 'assistant', {
      role: 'assistant',
      isLocalSystemCard: true,
      systemCardType: 'learn',
      systemCardData: { runId: 'r1', status: 'awaiting-review' },
    });
    const collecting = row('learn-progress', 'assistant', {
      isLocalSystemCard: true,
      systemCardType: 'learn',
      systemCardData: { runId: 'r2', status: 'collecting' },
    });
    const legacy = row('learn-legacy', 'assistant', {
      isLocalSystemCard: true,
      systemCardType: 'learn',
      systemCardData: { runId: 'r3' },
    });
    expect(projectAnswersOnly([question, reply, collecting, legacy, awaitingReview], false))
      .toEqual([question, reply, awaitingReview]);
    expect(projectDensityStandard([question, reply, collecting, legacy, awaitingReview], false))
      .toEqual([question, reply, collecting, legacy, awaitingReview]);
    expect(projectAnswersOnly([internal, receipt, awaitingReview], false)).toEqual([awaitingReview]);
    expect(projectDensityStandard([internal, receipt, awaitingReview], false)).toEqual([awaitingReview]);
  });
});

describe('tenth-round codex review findings', () => {
  it('preserves inherited finals across unrelated explicit deliveries', () => {
    const steer = row('machine-steer', 'user', {
      automationOrigin: { kind: 'session' },
      delivery: 'steer',
    });
    const final = row('inherited-final', 'assistant', {
      replyToClientId: 'machine-steer',
      content: 'Done',
      turnCompleted: true,
    });
    const groupDelivery = row('bot-group-private:group-lane:key-1', 'assistant', {
      content: 'Private update',
      sourceGroup: { groupId: 'g-1', name: 'Design' },
    });
    const explicitDelivery = row('explicit-delivery', 'assistant', {
      content: 'Shared update',
      explicitDelivery: true,
      turnCompleted: true,
    });
    expect(projectAnswersOnly([question, steer, final, groupDelivery], false))
      .toEqual([question, final, groupDelivery]);
    expect(projectAnswersOnly([question, steer, final, explicitDelivery], false))
      .toEqual([question, final, explicitDelivery]);
  });

  it('flushes settled legacy answers before appending local command cards', () => {
    const legacy = row('legacy-answer', 'assistant', {
      replyToClientId: 'question',
      content: 'Answer',
    });
    const contextCard = row('ctx-local', 'assistant', {
      systemCardType: 'context',
      isLocalSystemCard: true,
    });
    const helpCard = row('help-local', 'assistant', {
      systemCardType: 'help',
      isLocalSystemCard: true,
    });
    expect(projectAnswersOnly([question, legacy, contextCard], false))
      .toEqual([question, legacy, contextCard]);
    expect(projectAnswersOnly([question, legacy, helpCard], false))
      .toEqual([question, legacy, helpCard]);
  });
});

describe('seventh-round codex review findings', () => {
  it('preserves personal turns across task-move continuations', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const moveInput = row('task-move-continue:task-1', 'user', {
      isSyntheticTrigger: true,
      content: '',
    });
    const movedAnswer = row('moved-answer', 'assistant', {
      replyToClientId: 'task-move-continue:task-1',
      turnCompleted: true,
    });
    const personal: RenderItem[] = [question, moveInput, movedAnswer];
    expect(projectAnswersOnly(personal, false)).toEqual([question, movedAnswer]);
    expect(projectDensityStandard(personal, false)).toEqual([question, movedAnswer]);
    const machine: RenderItem[] = [internal, receipt, moveInput, movedAnswer];
    expect(projectAnswersOnly(machine, false)).toEqual([]);
    expect(projectDensityStandard(machine, false)).toEqual([]);
  });

  it('retains completed review reports in minimal density', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const reviewCard = row('review-1', 'assistant', {
      systemCardType: 'review',
      systemCardData: { status: 'completed', result: 'No findings.' },
    });
    const items: RenderItem[] = [question, reply, reviewCard];
    expect(projectAnswersOnly(items, false)).toEqual([question, reply, reviewCard]);
    expect(projectDensityStandard(items, false)).toEqual([question, reply, reviewCard]);
  });

  it('filters standard-density nav rail entries whose rows the density projection removes', async () => {
    const { deriveNavRailEntries } = await import('../components/chat/messageNavRailModel');
    const { filterStandardDensityNavRailEntries, projectDensityStandard } = await import(
      '../components/chat/answersOnlyProjection'
    );
    const ownQuestion = row('own-q', 'user', { content: 'Own question' });
    const ownerIm = row('owner-im', 'user', {
      content: 'Owner IM',
      hookSource: { im: 'feishu', origin: { sender: { isOwner: true } } },
    });
    const guestIm = row('guest-im', 'user', {
      content: 'Guest IM',
      hookSource: { im: 'feishu', origin: { sender: { isOwner: false } } },
    });
    const pluginQuestion = row('plugin-q', 'user', {
      content: 'Plugin question',
      sourcePlugin: { pluginId: 'plugin-1', name: 'Plugin' },
    });
    const answered = row('ask-1', 'ask_user', {
      askUserStatus: 'answered',
      askUserRequestId: 'req-1',
      askUserQuestions: [{ id: 'q', question: 'Which?' }],
      askUserAnswers: { q: 'a' },
    });
    const messages = [ownQuestion.message, ownerIm.message, guestIm.message, pluginQuestion.message, answered.message];
    const items = messages.map((message) => ({ type: 'message' as const, key: message.clientId, message }));
    const entries = deriveNavRailEntries(messages);
    expect(entries.map((entry) => entry.id)).toEqual(['own-q', 'owner-im', 'guest-im', 'plugin-q', 'ask-1']);
    const projected = projectDensityStandard(items, false);
    const renderedClientIds = new Set(collectClientIds(projected));
    const loadedEntryIds = new Set(entries.map((entry) => entry.id));
    expect(
      filterStandardDensityNavRailEntries(entries, loadedEntryIds, renderedClientIds).map((entry) => entry.id),
    ).toEqual(['own-q', 'owner-im', 'ask-1']);
    expect(
      filterStandardDensityNavRailEntries(entries, new Set(), new Set()).map((entry) => entry.id),
    ).toEqual(['own-q', 'owner-im', 'guest-im', 'plugin-q', 'ask-1'].filter((id) =>
      id === 'own-q' || id === 'owner-im' || id === 'ask-1'),
    );
  });
});

describe('sixteenth-round codex review findings', () => {
  it('retains unphased rich answers attributed to an internal steer in minimal density', () => {
    const steer = row('machine-steer', 'user', {
      automationOrigin: { kind: 'session' },
      delivery: 'steer',
    });
    const body = '```cindy-ui\n' + JSON.stringify({ seq: 1, op: 'create', id: 'heading', kind: 'heading', props: { text: 'Result' } }) + '\n';
    const rich = row('rich', 'assistant', { replyToClientId: 'machine-steer', content: body });
    const summary = row('summary', 'assistant', {
      replyToClientId: 'machine-steer', content: 'Final summary', turnCompleted: true,
    });
    const items: RenderItem[] = [question, steer, rich, toolRow('tool-1'), summary];
    for (const source of [items, groupWorkRuns(items, false)]) {
      expect(projectAnswersOnly(source, false)).toEqual([question, rich, summary]);
    }
  });

  it('retains voice-call transcripts after machine activity in both densities', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const voiceCard = row('voice-call:call-2', 'assistant', {
      systemCardType: 'voice-call',
      systemCardData: {
        record: {
          version: 1,
          callId: 'call-2',
          startedAt: 1,
          endedAt: 2,
          turns: [{ id: 'turn-1', role: 'user', text: 'What changed?', createdAt: 1, complete: true }],
          handoffs: [],
        },
      },
    });
    const items: RenderItem[] = [internal, receipt, voiceCard];
    expect(projectAnswersOnly(items, false)).toEqual([voiceCard]);
    expect(projectDensityStandard(items, false)).toEqual([voiceCard]);
  });

  it('filters plugin-sourced pending queue entries in minimal and standard density while keeping exceptions', () => {
    const chatMessage: ChatMessage = {
      clientId: 'plugin-queued', role: 'user', content: 'background plugin request',
    };
    const pluginSource: NonNullable<ChatMessage['sourcePlugin']> = { pluginId: 'plugin-1', name: 'Plugin' };
    const ownerSource: NonNullable<ChatMessage['sourcePlugin']> = {
      pluginId: 'plugin-1',
      name: 'IM',
      relay: {
        platform: 'feishu',
        chatType: 'direct',
        sender: { id: 'u1', name: 'Owner', isOwner: true },
      },
    };
    const guestSource: NonNullable<ChatMessage['sourcePlugin']> = {
      ...ownerSource,
      relay: { ...ownerSource.relay!, sender: { id: 'u2', name: 'Guest', isOwner: false } },
    };
    expect(isPendingQueueEntryRetainedInDensity({ chatMessage, sourcePlugin: pluginSource }, 'minimal')).toBe(false);
    expect(isPendingQueueEntryRetainedInDensity({ chatMessage, sourcePlugin: pluginSource }, 'standard')).toBe(false);
    expect(isPendingQueueEntryRetainedInDensity({ chatMessage, sourcePlugin: pluginSource }, 'detailed')).toBe(true);
    expect(isPendingQueueEntryRetainedInDensity({ chatMessage, sourcePlugin: guestSource }, 'standard')).toBe(false);
    expect(isPendingQueueEntryRetainedInDensity(
      { chatMessage: { ...chatMessage, sourcePlugin: guestSource } }, 'standard',
    )).toBe(false);
    expect(isPendingQueueEntryRetainedInDensity({ chatMessage, sourcePlugin: ownerSource }, 'minimal')).toBe(true);
    expect(isPendingQueueEntryRetainedInDensity({ chatMessage, sourcePlugin: ownerSource }, 'standard')).toBe(true);
    expect(isPendingQueueEntryRetainedInDensity({ chatMessage, sourcePlugin: pluginSource, held: true }, 'standard'))
      .toBe(true);
    expect(isPendingQueueEntryRetainedInDensity(
      { chatMessage, sourcePlugin: pluginSource, remoteDelivery: { state: 'waiting' } }, 'standard',
    )).toBe(true);
    expect(isPendingQueueEntryRetainedInDensity(
      { chatMessage: { ...chatMessage, askUserStatus: 'pending' }, sourcePlugin: pluginSource }, 'standard',
    )).toBe(true);
    expect(isPendingQueueEntryRetainedInDensity(
      {
        chatMessage: { ...chatMessage, blockedByGhost: { ghostId: 'g-1', ghostName: 'Ghost', reason: 'blocked' } },
        sourcePlugin: pluginSource,
      },
      'standard',
    )).toBe(true);
    expect(isPendingQueueEntryRetainedInDensity(
      { chatMessage, origin: { kind: 'session', senderSessionId: 's-1', displayText: 'task' }, sourcePlugin: pluginSource },
      'standard',
    )).toBe(false);
  });
});

describe('fifteenth-round codex review findings', () => {
  it('retains user-started review cards after machine activity in both densities', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const running = row('review-running', 'assistant', {
      systemCardType: 'review',
      systemCardData: { status: 'running', result: '' },
    });
    const completed = row('review-completed', 'assistant', {
      systemCardType: 'review',
      systemCardData: { status: 'completed', result: 'No findings.' },
    });
    const items: RenderItem[] = [internal, receipt, running, completed];
    expect(projectAnswersOnly(items, false)).toEqual([running, completed]);
    expect(projectDensityStandard(items, false)).toEqual([running, completed]);
  });

  it('retains completed voice-call transcripts in minimal density', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const voiceCard = row('voice-call:call-1', 'assistant', {
      systemCardType: 'voice-call',
      systemCardData: {
        record: {
          version: 1,
          callId: 'call-1',
          startedAt: 1,
          endedAt: 2,
          turns: [{ id: 'turn-1', role: 'user', text: 'What changed?', createdAt: 1, complete: true }],
          handoffs: [],
        },
      },
    });
    const items: RenderItem[] = [voiceCard];
    expect(projectAnswersOnly(items, false)).toEqual([voiceCard]);
    expect(projectDensityStandard(items, false)).toEqual([voiceCard]);
  });
});

describe('fourteenth-round codex review findings', () => {
  it('preserves unphased rich-answer deliveries before a later tool and summary in minimal density', () => {
    const body = '```cindy-ui\n' + JSON.stringify({ seq: 1, op: 'create', id: 'heading', kind: 'heading', props: { text: 'Result' } }) + '\n';
    const rich = row('rich', 'assistant', { replyToClientId: 'question', content: body });
    const summary = row('summary', 'assistant', {
      replyToClientId: 'question', content: 'Final summary', turnCompleted: true,
    });
    const items: RenderItem[] = [question, rich, toolRow('tool-1'), summary];
    for (const source of [items, groupWorkRuns(items, false)]) {
      expect(projectAnswersOnly(source, false)).toEqual([question, rich, summary]);
    }
  });

  it('hides completed replies whose originating input is not loaded in minimal and standard density', async () => {
    const { projectDensityStandard } = await import('../components/chat/answersOnlyProjection');
    const thinking = row('thinking', 'thinking');
    const completed = row('completed', 'assistant', {
      replyToClientId: 'machine-input', content: 'Task finished', turnCompleted: true,
    });
    const items: RenderItem[] = [thinking, completed];
    expect(projectAnswersOnly(items, false)).toEqual([]);
    expect(collectClientIds(projectDensityStandard(items, false))).not.toContain('completed');
    const personal = row('personal', 'assistant', {
      replyToClientId: 'question', content: 'Answer', turnCompleted: true,
    });
    const missing = row('missing', 'assistant', {
      replyToClientId: 'external-input', content: 'Attached answer', turnCompleted: true,
    });
    expect(projectAnswersOnly([question, personal, missing], false)).toEqual([question, personal, missing]);
    expect(collectClientIds(projectDensityStandard([question, personal, missing], false)))
      .toEqual(['question', 'personal', 'missing']);
  });
});
