import { BOT_DM_THREAD_ANCHOR_PREFIX } from '@cindy/maker-shared';
import type { RemoteMessage } from '@/session/types';

export const VISUAL_SILENT_TURNS_SESSION_ID = 'visual-teammate-silent-turns';
export const VISUAL_SILENT_TURNS_LIVE_SESSION_ID = 'visual-teammate-silent-turns-live';
export const VISUAL_SILENT_TURNS_TOPIC_SESSION_ID = 'visual-teammate-silent-turns-topic';
export const VISUAL_SILENT_TURNS_TOPIC_BOT_ID = 'visual-bot-silent-topic';
export const VISUAL_SILENT_TURNS_PAGE_TURNS = 12;

const TURN_COUNT = 50;
const STEPS_PER_TURN = 19;
const TURN_MS = 6 * 60_000;
const LIVE_TURNS = 6;
const LIVE_TURN_MS = 12_000;
const LIVE_STAGE_MS = [0, 2_000, 6_000] as const;
const PEER_SESSION_ID = 'ui-mock-showcase-feedback-zh';
const PEER_TITLE = '试玩反馈整理';

export type SilentTurnScene = 'silent' | 'no-closing' | 'handoff' | 'person' | 'question' | 'error';

const SCENES: readonly SilentTurnScene[] = [
  'person', 'silent', 'silent', 'silent', 'no-closing', 'handoff', 'question', 'silent', 'silent', 'error',
];

export function silentTurnSceneAt(turn: number): SilentTurnScene {
  return SCENES[turn % SCENES.length]!;
}

export function isVisualSilentTurnsSession(sessionId: string): boolean {
  return sessionId === VISUAL_SILENT_TURNS_SESSION_ID || sessionId === VISUAL_SILENT_TURNS_LIVE_SESSION_ID
    || sessionId === VISUAL_SILENT_TURNS_TOPIC_SESSION_ID;
}

type Append = (id: string, role: RemoteMessage['role'], content: unknown, patch?: Partial<RemoteMessage>) => void;

const letterMeta = (silenced: boolean) => ({
  origin: { kind: 'session', senderSessionId: PEER_SESSION_ID, senderSessionTitle: PEER_TITLE },
  ...(silenced ? { turnSilenced: true } : {}),
});
const closing = { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } };

function appendSteps(append: Append, prefix: string, count: number): void {
  for (let step = 0; step < count; step += 1) {
    const toolUseId = `${prefix}-tool-${step}`;
    append(toolUseId, 'tool_use', { toolName: 'Read', toolUseId, input: { file_path: `/repo/notes/${prefix}-${step}.md` } });
    append(`${toolUseId}-result`, 'tool_result', `第 ${step + 1} 份记录已读取，内容没有变化。`, { toolUseId });
  }
}

function appendTurn(append: Append, turn: number): void {
  const scene = silentTurnSceneAt(turn);
  const prefix = `silent-turn-${turn}`;
  const person = scene === 'person';
  append(prefix, 'user', person
    ? `第 ${turn + 1} 轮：今天的反馈整理得怎么样了？`
    : `第 ${turn + 1} 轮进度：新增 ${turn % 4 + 1} 条试玩反馈，已归到对应分类。`,
  { agentMeta: person ? null : letterMeta(scene !== 'question' && scene !== 'error') });
  append(`${prefix}-note`, 'assistant', '先核对新收到的记录。', { agentMeta: { assistantPhase: 'commentary' } });
  appendSteps(append, prefix, STEPS_PER_TURN);
  if (scene === 'handoff') {
    const toolUseId = `${prefix}-handoff`;
    append(toolUseId, 'tool_use', { toolName: 'send_to_session', toolUseId, input: {} });
    append(`${toolUseId}-result`, 'tool_result',
      { ok: true, target_session_id: PEER_SESSION_ID, target_title: PEER_TITLE, wake_kind: 'resumed' }, { toolUseId });
  }
  if (scene === 'no-closing') return;
  if (scene === 'question') {
    append(`${prefix}-question`, 'ask_user', {
      requestId: `${prefix}-question`,
      questions: [{ question: '这条反馈归到操作引导还是难度？', header: '分类', multiSelect: false,
        options: [{ label: '操作引导', description: '' }, { label: '难度', description: '' }] }],
      answers: { '这条反馈归到操作引导还是难度？': '操作引导' },
    });
    append(`${prefix}-reply`, 'assistant', '已按操作引导归类。', closing);
    return;
  }
  if (scene === 'error') {
    append(`${prefix}-error`, 'error', '网络中断，这一轮没有完成。');
    return;
  }
  append(`${prefix}-reply`, 'assistant', person
    ? `已整理到第 ${turn + 1} 轮，操作引导的反馈最多，其次是难度。`
    : `第 ${turn + 1} 轮反馈已归档，分类和数量都已核对，没有需要处理的问题。\n\n- 操作引导：${turn % 5 + 2} 条\n- 难度：${turn % 3 + 1} 条`,
  closing);
}

function collect(
  sessionId: string,
  build: (append: Append, startTurn: (at: number) => void) => void,
): RemoteMessage[] {
  const rows: RemoteMessage[] = [];
  let at = 0;
  build((id, role, content, patch) => {
    rows.push({ id, clientId: id, sessionId, role, content, toolUseId: null, agentMeta: null,
      createdAt: new Date(at).toISOString(), ...patch });
    at += 1_000;
  }, next => { at = next; });
  return rows;
}

export function silentTurnsVisualMessages(now: number): RemoteMessage[] {
  return collect(VISUAL_SILENT_TURNS_SESSION_ID, (append, startTurn) => {
    for (let turn = 0; turn < TURN_COUNT; turn += 1) {
      startTurn(now - (TURN_COUNT - turn) * TURN_MS);
      appendTurn(append, turn);
    }
  });
}

export function silentTurnsLiveVisualMessages(openedAt: number, stage: number): RemoteMessage[] {
  return collect(VISUAL_SILENT_TURNS_LIVE_SESSION_ID, (append, startTurn) => {
    startTurn(openedAt - 2 * TURN_MS);
    append('live-ask', 'user', '整理反馈时不用逐条告诉我，有问题再找我。');
    append('live-answer', 'assistant', '好的，我在后台处理，有需要你决定的再说。', closing);
    for (let turn = 0; turn < LIVE_TURNS; turn += 1) {
      const reached = stage - turn * LIVE_STAGE_MS.length;
      if (reached < 1) return;
      const prefix = `live-turn-${turn}`;
      const finished = reached >= LIVE_STAGE_MS.length;
      startTurn(openedAt + turn * LIVE_TURN_MS);
      append(prefix, 'user', `新增 ${turn + 1} 条试玩反馈，已归到对应分类。`, { agentMeta: letterMeta(finished) });
      if (reached < 2) return;
      append(`${prefix}-note`, 'assistant', '先核对新收到的记录。', { agentMeta: { assistantPhase: 'commentary' } });
      appendSteps(append, prefix, 3);
      if (!finished) return;
      append(`${prefix}-reply`, 'assistant', `第 ${turn + 1} 批反馈已归档，分类和数量都已核对。`, closing);
    }
  });
}

const TOPICS = [
  { rootClientId: 'topic-ask', sessionId: 'visual-silent-topic-notes', title: '整理试玩反馈', replyCount: 2 },
  { rootClientId: `${BOT_DM_THREAD_ANCHOR_PREFIX}visual`, sessionId: 'visual-silent-topic-plan', title: '下周试玩安排', replyCount: 3 },
] as const;

export function silentTurnsTopicSummaries(now: number) {
  return TOPICS.map(({ rootClientId, sessionId, replyCount }) => ({ rootClientId, sessionId, replyCount,
    rootSessionId: VISUAL_SILENT_TURNS_TOPIC_SESSION_ID, lastReplyAt: now - 60_000, lastAssistantAt: now - 60_000, createdAt: now - TURN_MS }));
}

export function silentTurnsTopicVisualMessages(now: number): RemoteMessage[] {
  const silenced = { agentMeta: { turnSilenced: true } };
  return collect(VISUAL_SILENT_TURNS_TOPIC_SESSION_ID, (append, startTurn) => {
    const send = (prefix: string, target: string, title: string) => {
      append(`${prefix}-send`, 'tool_use', { toolName: 'send_to_session', toolUseId: `${prefix}-send`, input: {} });
      append(`${prefix}-send-result`, 'tool_result',
        { ok: true, target_session_id: target, target_title: title, wake_kind: 'resumed' }, { toolUseId: `${prefix}-send` });
    };
    const [asked, opened] = TOPICS;
    startTurn(now - 5 * TURN_MS);
    append('topic-hello', 'user', '今天先看反馈，再排下周的试玩。');
    append('topic-hello-reply', 'assistant', '好的，长一点的内容我会放到话题里。', closing);
    startTurn(now - 4 * TURN_MS);
    append(asked.rootClientId, 'user', '把这批试玩反馈整理一下。', silenced);
    appendSteps(append, 'topic-ask', 4);
    send('topic-ask', asked.sessionId, asked.title);
    startTurn(now - 3 * TURN_MS);
    append('topic-plan', 'user', '再排一下下周的试玩。', silenced);
    append(opened.rootClientId, 'assistant', '下周试玩安排', { agentMeta: { turnCompleted: true } });
    appendSteps(append, 'topic-plan', 3);
    send('topic-plan', opened.sessionId, opened.title);
    startTurn(now - 2 * TURN_MS);
    append('topic-relay', 'user', '试玩名单已更新，共 12 人。', { agentMeta: letterMeta(true) });
    appendSteps(append, 'topic-relay', 2);
    send('topic-relay', PEER_SESSION_ID, PEER_TITLE);
    startTurn(now - TURN_MS);
    append('topic-question', 'user', '一共多少人报名？');
    append('topic-question-reply', 'assistant', '目前 12 人，名额还剩 3 个。', closing);
  });
}

export function silentTurnsLiveStages(): number[] {
  return Array.from({ length: LIVE_TURNS }, (_, turn) =>
    LIVE_STAGE_MS.map(at => 3_000 + turn * LIVE_TURN_MS + at)).flat();
}
