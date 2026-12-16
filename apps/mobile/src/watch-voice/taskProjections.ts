import {
  answerKey,
  askAnswerError,
  askQuestionOptions,
  buildAskUserQuestionDecision,
  buildPermissionReviewPresentation,
  describePermissionAction,
  normalizeAskQuestions,
  permissionInput,
  permissionRiskSummary,
  permissionToolName,
  readRequestId,
  remoteInteractionHandling,
  type InteractionRequestLike,
  type PendingInteractionLike,
} from '@cindy/maker-shared/interaction';
import type { WatchHostSummary, WatchQuestionItem } from './protocol';

export const WATCH_CONCLUSION_LIMIT = 50;
const WATCH_VISIBLE_DETAIL_LIMIT = 160;
const WATCH_VISIBLE_QUESTION_LIMIT = 200;
const WATCH_VISIBLE_OPTION_LIMIT = 60;
const WATCH_MAX_OPTIONS = 6;

const REVIEWABLE_COMMAND_RE =
  /^(?:(?:ls|pwd|cat|head|tail|wc|rg|grep)(?:\s|$)|git\s+(?:status|diff|log|show)(?:\s|$)|(?:pnpm|npm|yarn)\s+(?:run\s+)?(?:test|lint|typecheck|build)(?:\s|$))/;
const COMMAND_CONTROL_RE = /[;&|<>`$\n\\]|--output\b|--pre\b/;
const SENSITIVE_PATH_RE =
  /(?:^|[\s/])\.(?:ssh|aws|gnupg|env|netrc|npmrc|zshrc|bashrc|bash_profile|zprofile|git)(?:[\s/.]|$)|\/(?:etc|System|Library\/Launch(?:Agents|Daemons))\//i;
const CONSEQUENTIAL_TEXT_RE =
  /发送|發送|发出|寄出|邮件|郵件|付款|支付|转账|轉帳|购买|購買|下单|下單|删除|刪除|清空|覆盖|覆蓋|合并|合併|发布|發布|發佈|部署|授权|授權|推送|\b(?:send|e-?mail|pay|payment|purchase|buy|order|transfer|delete|remove|erase|wipe|overwrite|merge|publish|deploy|release|push|grant|authori[sz]e)\b/i;

function cleanConclusionLine(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('|') || /^(?:[-*_=]\s*){3,}$/.test(trimmed)) return null;
  const line = trimmed
    .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d{1,2}[.)]\s+)+/, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return line || null;
}

export function condenseWatchConclusion(raw: string, limit = WATCH_CONCLUSION_LIMIT): string {
  const rows = raw
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>\n]+>/g, '')
    .split('\n');
  const clean = (items: string[]) => items.map(cleanConclusionLine).filter((line): line is string => line !== null);
  const complete = (item: string) => !/[:：]$/.test(item);
  const lines = clean(rows);
  const body = clean(rows.filter((row) => !/^\s*#{1,6}\s/.test(row)));
  const line = body.find(complete) ?? lines.find(complete) ?? lines[0] ?? '';
  const end = /[。！？!?]|\.(?=\s|$)/.exec(line);
  const characters = Array.from(end ? line.slice(0, end.index + end[0].length) : line);
  if (characters.length <= limit) return characters.join('');
  const head = characters.slice(0, limit - 1);
  const cut = head.findLastIndex((character) => '，、；,; '.includes(character));
  return `${(cut >= Math.floor(limit / 2) ? head.slice(0, cut) : head).join('').trim()}…`;
}

export function watchApprovalRequiresPhone(request: InteractionRequestLike): boolean {
  const presentation = buildPermissionReviewPresentation(request);
  if (presentation.riskSummary || permissionRiskSummary(request)) return true;
  if (presentation.sharedProviderTrust || presentation.autoReviewReason) return true;
  const action = describePermissionAction(permissionToolName(request), permissionInput(request));
  const preview = action.preview.trim();
  if (!preview || Array.from(preview).length > WATCH_VISIBLE_DETAIL_LIMIT) return true;
  switch (action.kind) {
    case 'file-read':
      return SENSITIVE_PATH_RE.test(preview);
    case 'file-write':
      return SENSITIVE_PATH_RE.test(preview) || /^(?:delete|remove)\s/im.test(preview);
    case 'command':
      return COMMAND_CONTROL_RE.test(preview)
        || SENSITIVE_PATH_RE.test(preview)
        || !REVIEWABLE_COMMAND_RE.test(preview);
    default:
      return true;
  }
}

function answerableQuestion(request: InteractionRequestLike) {
  if (request.kind !== 'ask_user_question' || request.delivery === 'async') return null;
  const questions = normalizeAskQuestions(request.questions);
  const question = questions[0];
  if (questions.length !== 1 || !question || question.multiSelect) return null;
  const options = askQuestionOptions(question);
  const labels = options.map((option) => option.label);
  if (labels.length === 0 || labels.length > WATCH_MAX_OPTIONS) return null;
  if (labels.some((label) => Array.from(label).length > WATCH_VISIBLE_OPTION_LIMIT)) return null;
  if (Array.from(question.question).length > WATCH_VISIBLE_QUESTION_LIMIT) return null;
  const shown = [question.header, question.question, ...options.flatMap((option) => [option.label, option.description])];
  if (shown.some((text) => text && CONSEQUENTIAL_TEXT_RE.test(text))) return null;
  return { question, labels };
}

export function projectWatchQuestionItem(
  item: PendingInteractionLike,
  context: { sessionId: string; deviceId: string; sessionTitle: string },
): WatchQuestionItem | null {
  if (item.request?.kind !== 'ask_user_question' || remoteInteractionHandling(item) !== 'resolvable') return null;
  const requestId = readRequestId(item);
  const text = normalizeAskQuestions(item.request.questions)[0]?.question.trim();
  if (!requestId || !text) return null;
  const answerable = answerableQuestion(item.request);
  return {
    requestId,
    sessionId: context.sessionId,
    deviceId: context.deviceId,
    sessionTitle: (context.sessionTitle || 'Cindy').slice(0, 160),
    question: text.slice(0, 400),
    options: answerable?.labels ?? [],
    requiresPhone: !answerable,
  };
}

export function buildWatchQuestionDecision(
  item: PendingInteractionLike,
  option: string,
): Record<string, unknown> | null {
  const answerable = answerableQuestion(item.request);
  if (!answerable || !answerable.labels.includes(option) || askAnswerError(answerable.question, option)) return null;
  return buildAskUserQuestionDecision({ [answerKey(answerable.question)]: option });
}

export function watchWakeProxies(
  targetDeviceId: string,
  onlineDeviceIds: readonly string[],
  entries: ReadonlyMap<string, { kind: string; wakeableDeviceIds?: readonly string[] }>,
): string[] {
  return onlineDeviceIds.filter((id) => {
    const entry = entries.get(id);
    return entry?.kind === 'ready' && entry.wakeableDeviceIds?.includes(targetDeviceId) === true;
  });
}

export function projectWatchHosts(
  hosts: readonly { deviceId: string; name: string; online: boolean }[],
  entries: Parameters<typeof watchWakeProxies>[2],
): WatchHostSummary[] {
  const online = hosts.filter((host) => host.online).map((host) => host.deviceId);
  return hosts.slice(0, 16).map((host) => ({
    deviceId: host.deviceId,
    name: host.name.slice(0, 128),
    online: host.online,
    canWake: !host.online && watchWakeProxies(host.deviceId, online, entries).length > 0,
  }));
}
