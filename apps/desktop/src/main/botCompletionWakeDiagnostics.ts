import { createHash } from 'node:crypto';
import { createLogger } from './logger.js';
import { taskResultClientIdForInput } from '../shared/botCollaboration.js';

/**
 * 完成唤醒（`bot-delegation-completion:*`）的投递分支诊断。
 *
 * 维护者验收要回答两件事：这条唤醒走的是**直发**（绕过输入协调器）还是**队列**，以及
 * `done` 时刻**未过滤**的输入快照有几项。现有诊断分不出来 —— 界面空闲、数据库里有唤醒
 * 行都不能证明直发（冷启动恢复仍经过输入协调器）。
 *
 * 只记固定枚举、计数和哈希（sha256 前 12 位，与 `explicit-stop` 同一套算法）：不采集
 * 消息正文，不记任务标题、路径与文件名。验收方可用同一算法对数据库里的 `client_id`
 * 取哈希来对齐同一条唤醒。
 */
const log = createLogger('bot-completion-wake');

export type BotCompletionWakeDelivery = 'direct' | 'coordinator';

function ref(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/** 只有完成唤醒的 client_id 才进这条诊断；人工提问与 V2 协同输入不记。 */
export function isBotCompletionWakeClientId(clientId: string): boolean {
  return taskResultClientIdForInput(clientId) !== null;
}

/** 唤醒落库那一刻记：直发（不进队列）还是协调器派发（排队 / 冷启动恢复）。 */
export function recordBotCompletionWakeDelivery(params: {
  sessionId: string;
  clientId: string;
  delivery: BotCompletionWakeDelivery;
}): void {
  log.info('bot completion wake ' + JSON.stringify({
    kind: 'delivery',
    session: ref(params.sessionId),
    client: ref(params.clientId),
    delivery: params.delivery,
  }));
}

/** `done` 时刻的未过滤输入快照：项数 + 本轮消费掉的完成唤醒（哈希）。 */
export function recordBotCompletionWakeSnapshot(params: {
  sessionId: string;
  clientIds: readonly string[];
  snapshotSize: number;
}): void {
  log.info('bot completion wake ' + JSON.stringify({
    kind: 'snapshot',
    session: ref(params.sessionId),
    clients: params.clientIds.map(ref),
    snapshotSize: params.snapshotSize,
  }));
}
