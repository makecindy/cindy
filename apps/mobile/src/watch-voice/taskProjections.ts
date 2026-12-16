import {
  answerKey,
  askAnswerError,
  askQuestionOptions,
  buildAskUserQuestionDecision,
  describePermissionAction,
  normalizeAskQuestions,
  permissionInput,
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

const REVIEWABLE_COMMAND_RE = /^(?:pwd|ls|git status(?: --short| --porcelain)?)$/;
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;
const SENSITIVE_PATH_RE =
  /(?:^|[\\/])(?:\.|~|(?:etc|proc|dev|sys|system|library|private|secrets?|credentials?|keychains?)(?:[\\/]|$))|[\\:*?<>|%]|\.(?:pem|key|p12|pfx|jks|keystore)$|(?:id_rsa|id_ed25519|password|token|credential|secret)/i;
const CONSEQUENTIAL_TEXT_RE =
  /发信|發信|发送|發送|发出|發出|发给|發給|发消息|發消息|发一条|發一條|转发|轉發|寄出|邮件|郵件|回信|付款|支付|转账|轉帳|转款|打款|转钱|付费|交易|汇款|匯款|购买|購買|下单|下單|扣款|充值|退款|订阅|訂閱|删除|刪除|删掉|刪掉|清理|移除|清空|清除|销毁|銷毀|覆盖|覆蓋|合并|合併|发布|發布|發佈|部署|授权|授權|允许|允許|推送|分享|共享|公开|公開|上传|上傳|安装|安裝|执行|執行|重置|密码|密碼|秘钥|密钥|金鑰|批准|送信|削除|支払|購入|전송|삭제|결제|보내|구매|[€$¥£￥]|\b(?:send(?:ing)?|sent|e-?mail|message|forward|pay(?:ments?|ing)?|transaction|checkout|purchase|buy|order|transfer|wire|charge|refund|subscribe|delet\w*|remov\w*|erase|wipe|destroy|discard|drop|trash|purge|proceed|overwrite|merge|publish|deploy|release|push|grant|authori[sz]e|approve|granting|share|upload|install|execute|reset|password|secret|token|sudo|rm|enviar|pagar|borrar|eliminar|apagar|excluir|envoyer|payer|supprimer|senden|bezahlen|löschen|kirim|bayar|hapus)\b/i;
const ORDINARY_CHOICE_RE =
  /选|選|哪个|哪個|哪种|哪種|颜色|顏色|偏好|喜欢|喜歡|风格|風格|格式|方案|どれ|どの|어떤|\b(?:which|choose|pick|prefer|color|colour|format|style|language|option|quelle?|choisir|cuál|elige|qual|escolh\w*|welche\w*|wähl\w*|pilih)\b/i;

export function watchRequestIsCurrent(request: InteractionRequestLike, now = Date.now()): boolean {
  if (request.terminal === true || request.expired === true || request.resolved === true) return false;
  for (const raw of [request.expiresAtMs, request.expiresAt]) {
    if (raw === undefined) continue;
    const expiry = typeof raw === 'string' ? Date.parse(raw) : raw;
    if (typeof expiry !== 'number' || !Number.isFinite(expiry) || expiry <= now) return false;
  }
  return true;
}

function requiresFullReview(request: InteractionRequestLike): boolean {
  if (request.metadata !== undefined && (!request.metadata || typeof request.metadata !== 'object'
    || Array.isArray(request.metadata) || Object.keys(request.metadata).length > 0)) return true;
  return Object.keys(request).some((key) => /risk|requiresPhone|requiresConfirmation|sensitive|sideEffect|^action$|^operation$/i.test(key))
    || [request.title, request.description, request.displayName].some((text) =>
      text != null && (typeof text !== 'string' || consequential(text)));
}

function consequential(text: string): boolean {
  return UNSAFE_TEXT_RE.test(text) || CONSEQUENTIAL_TEXT_RE.test(text.normalize('NFKC'));
}

function safePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && value !== '/'
    && !UNSAFE_TEXT_RE.test(value) && !SENSITIVE_PATH_RE.test(value.normalize('NFKC'));
}

function cleanConclusionLine(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^(?: {4}|\t)/.test(raw) || /[|\t]/.test(trimmed) || /^(?:[-*_=]\s*){3,}$/.test(trimmed)) return null;
  if (/^(?:\x60[^\x60]+\x60|(?:const|let|var|func|function|def|import|class)\s+[\w$]+.*|[{}[\]].*)$/.test(trimmed)) return null;
  const line = trimmed
    .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d{1,2}[.)]\s+)+/, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return line || null;
}

export function condenseWatchConclusion(raw: string, limit = WATCH_CONCLUSION_LIMIT): string {
  if (limit < 1) return '';
  const rows = raw
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, '\n')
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
  if (request.kind !== 'permission' || !watchRequestIsCurrent(request) || requiresFullReview(request)) return true;
  const tool = permissionToolName(request);
  if (tool !== request.toolName) return true;
  const input = permissionInput(request);
  const action = describePermissionAction(tool, input);
  if (!action.preview || Array.from(action.preview).length > WATCH_VISIBLE_DETAIL_LIMIT) return true;
  const keys = Object.keys(input);
  if (action.kind === 'file-read') {
    return keys.length !== 1 || !['file_path', 'path'].includes(keys[0]!) || !safePath(input[keys[0]!]);
  }
  if (action.kind !== 'command' || !['bash', 'exec', 'shell', 'run_command', 'local_shell'].includes(tool.toLowerCase())) return true;
  const command = input.command ?? input.cmd;
  const cwd = input.cwd ?? input.workdir;
  return typeof command !== 'string' || !REVIEWABLE_COMMAND_RE.test(command)
    || (cwd !== undefined && !safePath(cwd))
    || keys.length !== (cwd === undefined ? 1 : 2)
    || keys.some((key) => !['command', 'cmd', 'cwd', 'workdir'].includes(key));
}

export function reviewableQuestion(request: InteractionRequestLike) {
  if (request.kind !== 'ask_user_question' || request.delivery !== undefined || request.isBlocking === false
    || !watchRequestIsCurrent(request) || requiresFullReview(request)
    || !Array.isArray(request.questions) || request.questions.length !== 1) return null;
  const question = normalizeAskQuestions(request.questions)[0];
  const raw = request.questions[0];
  if (!question || question.multiSelect || requiresFullReview(raw)
    || (raw.multiSelect !== undefined && raw.multiSelect !== false)
    || (raw.answerConstraints !== undefined && !question.answerConstraints)
    || (raw.options !== undefined && (!Array.isArray(raw.options) || raw.options.length !== question.options?.length))) return null;
  const options = askQuestionOptions(question);
  const labels = options.map((option) => option.label);
  if (new Set(labels.map((label) => label.normalize('NFKC').trim().toLowerCase())).size !== labels.length) return null;
  if (labels.some((label) => !label.trim() || askAnswerError(question, label))) return null;
  const shown = [question.header, question.question, ...(question.answerConstraints?.choices ?? []),
    ...(question.options ?? []).flatMap((option) => [option.label, option.description, option.preview])];
  if (shown.some((text) => text && consequential(text))) return null;
  if (raw.options?.some((option: InteractionRequestLike) => requiresFullReview(option) || option.preview != null)) return null;
  if (!ORDINARY_CHOICE_RE.test(question.question.normalize('NFKC'))) return null;
  return { question, labels, options };
}

function answerableQuestion(request: InteractionRequestLike) {
  const safe = reviewableQuestion(request);
  if (!safe || safe.labels.length === 0 || safe.labels.length > WATCH_MAX_OPTIONS) return null;
  if (safe.labels.some((label) => Array.from(label).length > WATCH_VISIBLE_OPTION_LIMIT)) return null;
  if (Array.from(safe.question.question).length > WATCH_VISIBLE_QUESTION_LIMIT) return null;
  return safe;
}

export function projectWatchQuestionItem(
  item: PendingInteractionLike,
  context: { sessionId: string; deviceId: string; sessionTitle: string },
): WatchQuestionItem | null {
  if (item.request?.kind !== 'ask_user_question' || remoteInteractionHandling(item) !== 'resolvable') return null;
  const requestId = readRequestId(item);
  const text = normalizeAskQuestions(item.request.questions)[0]?.question.trim();
  if (!requestId || !text) return null;
  const answerable = item.retainedDraft ? null : answerableQuestion(item.request);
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
  const answerable = item.retainedDraft ? null : answerableQuestion(item.request);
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
