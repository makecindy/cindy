import { estimateWordTokens } from '../shared/calibrated-token-speed.js';

export interface RecordedCodexStream {
  format: 'codex-stream-timing/1';
  model: string;
  note: string;
  events: RecordedCodexEvent[];
}

export type RecordedCodexEvent =
  | [number, 't']
  | [number, 'b' | 'e', string, string]
  | [number, 'd', string, number]
  | [number, 'z', string, number]
  | [number, 'u', number, number]
  | [number, 'x']
  | [number, 's', number, number]
  | [number, 'r'];

export interface TimedCodexNotification {
  t: number;
  msg: { method?: string; params?: Record<string, unknown> };
}

const TURN_ID = 'recorded-turn';
const THREAD_ID = 'recorded-thread';

export function compactCodexStream(lines: TimedCodexNotification[], model: string, note: string): RecordedCodexStream {
  const events: RecordedCodexEvent[] = [];
  let origin: number | null = null;
  const ids = new Map<string, string>();
  const anonymous = (id: unknown): string => {
    const key = String(id);
    if (!ids.has(key)) ids.set(key, `item-${ids.size + 1}`);
    return ids.get(key)!;
  };
  for (const { t, msg } of lines) {
    const params = msg.params ?? {};
    const item = params.item as { id?: string; type?: string } | undefined;
    if (msg.method === 'turn/started') origin ??= t;
    if (origin === null) continue;
    const at = t - origin;
    switch (msg.method) {
      case 'turn/started':
        events.push([at, 't']);
        break;
      case 'item/started':
      case 'item/completed':
        if (item?.id && item.type && item.type !== 'userMessage') {
          events.push([at, msg.method === 'item/started' ? 'b' : 'e', anonymous(item.id), item.type]);
        }
        break;
      case 'item/agentMessage/delta': {
        const words = estimateWordTokens(String(params.delta ?? ''));
        if (words > 0) events.push([at, 'd', anonymous(params.itemId), words]);
        break;
      }
      case 'item/reasoning/summaryTextDelta': {
        const words = estimateWordTokens(String(params.delta ?? ''));
        if (words > 0) events.push([at, 'z', anonymous(params.itemId), words]);
        break;
      }
      case 'thread/tokenUsage/updated': {
        const last = (params.tokenUsage as { last?: { outputTokens?: number; reasoningOutputTokens?: number } } | undefined)?.last;
        events.push([at, 'u', last?.outputTokens ?? 0, last?.reasoningOutputTokens ?? 0]);
        break;
      }
      case 'turn/moderationMetadata':
        events.push([at, 'x']);
        break;
      case 'cindy/response/timing':
        events.push([at, 's', Number(params.sampledTokensTotal), Number(params.samplingMs)]);
        break;
      case 'turn/completed':
        events.push([at, 'r']);
        break;
      default:
        break;
    }
  }
  return { format: 'codex-stream-timing/1', model, note, events };
}

export function expandCodexStream(stream: RecordedCodexStream): TimedCodexNotification[] {
  const notify = (t: number, method: string, params: Record<string, unknown>): TimedCodexNotification =>
    ({ t, msg: { method, params: { threadId: THREAD_ID, turnId: TURN_ID, ...params } } });
  return stream.events.map((recorded): TimedCodexNotification => {
    const t = recorded[0];
    switch (recorded[1]) {
      case 't':
        return notify(t, 'turn/started', { turn: { id: TURN_ID } });
      case 'b':
      case 'e':
        return notify(t, recorded[1] === 'b' ? 'item/started' : 'item/completed', {
          item: { id: recorded[2], type: recorded[3], text: '', summary: [], content: [], command: 'recorded' },
        });
      case 'd':
        return notify(t, 'item/agentMessage/delta', { itemId: recorded[2], delta: 'w '.repeat(recorded[3]) });
      case 'u':
        return notify(t, 'thread/tokenUsage/updated', {
          tokenUsage: { last: { outputTokens: recorded[2], reasoningOutputTokens: recorded[3] } },
        });
      case 'z':
        return notify(t, 'item/reasoning/summaryTextDelta', { itemId: recorded[2], summaryIndex: 0, delta: 'w '.repeat(recorded[3]) });
      case 'x':
        return notify(t, 'turn/moderationMetadata', {});
      case 's':
        return notify(t, 'cindy/response/timing', {
          responseId: `recorded-response-${recorded[2]}`, sampledTokensTotal: recorded[2], samplingMs: recorded[3],
        });
      case 'r':
        return notify(t, 'turn/completed', { turn: { id: TURN_ID, status: 'completed' } });
    }
  });
}
