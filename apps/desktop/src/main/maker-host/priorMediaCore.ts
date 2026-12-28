import { activeFeishuGroupTurn } from '../im/shared/groupHistoryAccess.js';

interface LocalTurn {
  source: string;
  feishuBotAppId: string | null;
  feishuOpenId: string | null;
  agentKind: string;
  status: string;
  sdkSessionId: string | null;
  parentSessionId: string | null;
  remoteHostId: string | null;
  activeTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
}

type Evidence = {
  token: symbol;
  start: number;
  prior: readonly string[];
  latest: readonly string[];
};

const owners = new WeakMap<object, Map<string, Evidence>>();

export function mediaTurn(sessionId: string, headers: Record<string, string>) {
  const match = /^(cli_[a-z0-9]+)\/(oc_[a-z0-9]+)$/.exec(
    process.env.CINDY_FEISHU_PRIOR_MEDIA_LANE ?? '',
  );
  if (!match) return;
  const appId = match[1];
  const chat = match[2];
  const turn = activeFeishuGroupTurn(sessionId, appId, chat);
  if (!turn) return;
  try {
    turn.assertConnected();
  } catch {
    return;
  }
  const normalized = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const thread = normalized.get('thread-id');
  if (
    !thread ||
    normalized.size !== Object.keys(headers).length ||
    normalized.has('x-codex-parent-thread-id') ||
    normalized.has('x-openai-subagent')
  )
    return;
  const current = () => turn.current() && process.env.CINDY_FEISHU_PRIOR_MEDIA_LANE === match[0];
  const matches = (row: LocalTurn) =>
    row.status === 'active' &&
    row.source === 'feishu' &&
    row.agentKind === 'codex' &&
    !row.remoteHostId &&
    !row.parentSessionId &&
    row.sdkSessionId === thread &&
    row.feishuBotAppId === appId &&
    row.feishuOpenId === turn.userId;
  return {
    current,
    bind(owner: object, row: LocalTurn) {
      const start = row.activeTurnStartedAt;
      const end = row.lastTurnEndedAt ?? 0;
      if (!matches(row) || !start || start <= end || !current()) return;
      const key = JSON.stringify([appId, chat, turn.topic, sessionId, thread]);
      const lanes = owners.get(owner) ?? new Map<string, Evidence>();
      const saved = lanes.get(key);
      const same = saved?.token === turn.token;
      if (saved && (same ? saved.start !== start : saved.start > end)) return;
      const prior = same ? saved.prior : (saved?.latest ?? []);
      let limit = prior.length;
      let projecting = false;
      let next: readonly string[] | undefined;
      return {
        get projecting() {
          return projecting;
        },
        validate(latest: LocalTurn | undefined) {
          turn.assertConnected();
          if (
            !current() ||
            (projecting && owners.get(owner)?.get(key) !== saved) ||
            !latest ||
            !matches(latest) ||
            latest.activeTurnStartedAt !== start ||
            latest.lastTurnEndedAt !== row.lastTurnEndedAt
          )
            throw new Error('Media turn changed');
        },
        sharedPrefix(items: readonly string[], latestUser: number) {
          if (owners.get(owner)?.get(key) !== saved) return 0;
          next = items;
          let n = 0;
          while (n < items.length && prior[n] === items[n]) n++;
          limit = Math.min(n, latestUser);
          projecting = limit > 0;
          return limit;
        },
        commit() {
          if (!next || owners.get(owner)?.get(key) !== saved || !current()) return;
          const target = owners.get(owner) ?? lanes;
          owners.set(owner, target);
          target.delete(key);
          if (target.size >= 32) target.delete(target.keys().next().value!);
          target.set(key, { token: turn.token, start, prior: prior.slice(0, limit), latest: next });
        },
      };
    },
  };
}
