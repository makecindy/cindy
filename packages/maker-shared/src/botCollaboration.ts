export type BotCollaborationRole =
  | 'delegation-request'
  | 'delegation-result'
  | 'guest-result'
  | 'interjection'
  | 'guest-request'
  | 'result-mirror';

export interface BotCollaborationMeta {
  v: 1;
  role: BotCollaborationRole;
  delegationId: string;
  fromBotId: string;
  fromBotName: string;
  toBotId: string | null;
  toBotName: string;
  parentSessionId: string | null;
  childSessionId: string | null;
  objective: string;
  interjectionPreview?: string;
  result?: {
    title?: string;
    workingDir?: string;
    runSequence: number;
    status: 'completed' | 'failed' | 'cancelled' | 'timed-out';
    text: string;
    error?: string;
    artifacts: Array<{ absolutePath: string }>;
  };
}

export const BOT_INTERJECTION_PREVIEW_MAX = 200;

export function botInterjectionPreview(text: string): string {
  const line = text.split(/\r?\n/).map((value) => value.trim()).find(Boolean) ?? '';
  return Array.from(line).slice(0, BOT_INTERJECTION_PREVIEW_MAX).join('');
}

const ROLES = new Set<BotCollaborationRole>([
  'delegation-request',
  'delegation-result',
  'guest-result',
  'interjection',
  'guest-request',
  'result-mirror',
]);

function optionalId(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  return undefined;
}

export function readBotCollaborationMeta(value: unknown): BotCollaborationMeta | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.v !== 1) return null;
  if (typeof raw.role !== 'string' || !ROLES.has(raw.role as BotCollaborationRole)) return null;
  if (typeof raw.delegationId !== 'string' || !raw.delegationId) return null;
  if (typeof raw.fromBotId !== 'string' || !raw.fromBotId) return null;
  if (raw.toBotId !== null && (typeof raw.toBotId !== 'string' || !raw.toBotId)) return null;
  if (typeof raw.fromBotName !== 'string' || typeof raw.toBotName !== 'string') return null;
  if (typeof raw.objective !== 'string') return null;
  const parentSessionId = optionalId(raw.parentSessionId);
  const childSessionId = optionalId(raw.childSessionId);
  if (parentSessionId === undefined || childSessionId === undefined) return null;
  const receipt = raw as unknown as BotCollaborationMeta;
  if (receipt.role === 'delegation-result' && (!receipt.result || !Number.isSafeInteger(receipt.result.runSequence)
    || receipt.result.runSequence < 1 || !['completed', 'failed', 'cancelled', 'timed-out'].includes(receipt.result.status)
    || (receipt.result.workingDir !== undefined && typeof receipt.result.workingDir !== 'string')
    || (receipt.result.title !== undefined && typeof receipt.result.title !== 'string')
    || (receipt.result.error !== undefined && typeof receipt.result.error !== 'string')
    || typeof receipt.result.text !== 'string' || !Array.isArray(receipt.result.artifacts)
    || receipt.result.artifacts.some((file) => !file || typeof file.absolutePath !== 'string'))) return null;
  return {
    v: 1,
    role: raw.role as BotCollaborationRole,
    delegationId: raw.delegationId,
    fromBotId: raw.fromBotId,
    fromBotName: raw.fromBotName,
    toBotId: raw.toBotId,
    toBotName: raw.toBotName,
    parentSessionId,
    childSessionId,
    ...(receipt.result ? { result: receipt.result } : {}),
    objective: raw.objective,
    ...(raw.role === 'interjection' && typeof raw.interjectionPreview === 'string'
      && botInterjectionPreview(raw.interjectionPreview)
      ? { interjectionPreview: botInterjectionPreview(raw.interjectionPreview) }
      : {}),
  };
}

export const BOT_DELEGATION_CLIENT_ID = {
  resultRun: (delegationId: string, runSequence: number) =>
    `bot-delegation-result:${delegationId}:${runSequence}`,
  completionRun: (delegationId: string, runSequence: number) =>
    runSequence <= 1
      ? `bot-delegation-completion:${delegationId}`
      : `bot-delegation-completion:${delegationId}:${runSequence}`,
} as const;

export function placeBotTaskCardsAfterIntroduction<T>(
  messages: readonly T[],
  classify: (message: T) => 'boundary' | 'task' | 'prose' | 'other',
): T[] {
  const output: T[] = [];
  let turn: T[] = [];
  const flush = () => {
    let nextProse = -1;
    const movable = new Set<number>();
    for (let index = turn.length - 1; index >= 0; index -= 1) {
      const kind = classify(turn[index]);
      if (kind === 'prose') nextProse = index;
      else if (kind === 'task' && nextProse >= 0) movable.add(index);
    }
    let pending: T[] = [];
    for (let index = 0; index < turn.length; index += 1) {
      if (movable.has(index)) pending.push(turn[index]);
      else {
        output.push(turn[index]);
        if (classify(turn[index]) === 'prose') {
          for (const message of pending) output.push(message);
          pending = [];
        }
      }
    }
    turn = [];
  };
  for (const message of messages) {
    if (classify(message) === 'boundary') flush();
    turn.push(message);
  }
  flush();
  return output;
}

export function readBotTaskResults(value: unknown): BotCollaborationMeta[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap(raw => {
    const card = readBotCollaborationMeta(raw);
    if (card?.role !== 'delegation-result' || !card.result) return [];
    const key = botTaskResultKey(card);
    if (seen.has(key)) return [];
    seen.add(key);
    return [card];
  });
}

export function botTaskResultKey(card: BotCollaborationMeta): string {
  return BOT_DELEGATION_CLIENT_ID.resultRun(card.delegationId, card.result!.runSequence);
}

export function taskResultClientIdForInput(clientId: string): string | null {
  const match = /^bot-delegation-completion:([^:]+)(?::([1-9]\d*))?$/.exec(clientId);
  if (!match) return null;
  const run = match[2] ? Number(match[2]) : 1;
  return Number.isSafeInteger(run) ? BOT_DELEGATION_CLIENT_ID.resultRun(match[1], run) : null;
}
