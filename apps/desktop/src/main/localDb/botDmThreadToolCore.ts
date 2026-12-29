import { createHash } from 'node:crypto';
import type { XdtHelperMcpDeps } from '@cindy/mcps';
import { BOT_DM_THREAD_ANCHOR_PREFIX } from '@cindy/maker-shared';
import { botDmThreadRouteKey, parseBotDmThreadRouteKey } from '../../shared/botDmThread.js';
import { getCurrentDbClientSnapshot } from './client/current.js';
import { botDmThreadAnchorVisibleSql, botDmThreadAuthoritySql, type BotDmThreadAuthority } from './botDmThreadAuthorityCore.js';
import { ensureDmThread } from './botDmThreadOperationsCore.js';

type Topics = NonNullable<XdtHelperMcpDeps['botDmThreads']>;
type Context = Parameters<Topics['run']>[0];
type Ports = Omit<Parameters<typeof ensureDmThread>[0], 'client' | 'guard' | 'assertCurrent' | 'assertDeliveryCurrent'>;

export function createBotDmThreadToolCallbacks(ports: {
  capture(context: Context): { assertCurrent(): void; assertOwnerCurrent(): void } | undefined;
  createPorts(assertCurrent: () => void): Ports;
}): Topics {
  const denied = { ok: false, errorCode: 'PERMISSION_DENIED', message: 'An active private buddy conversation is required.' } as const;

  async function authorize(context: Context, signal?: AbortSignal) {
    const id = context.sessionId;
    if (!id || !context.sessionInstanceId || context.hostCaller || context.remoteHostId || signal?.aborted) return;
    const db = getCurrentDbClientSnapshot();
    const caller = ports.capture(context);
    if (!db || !caller) return;
    function assertOwnerCurrent() {
      if (db !== getCurrentDbClientSnapshot()) throw Object.assign(new Error(denied.message), { code: denied.errorCode });
      caller!.assertOwnerCurrent();
    }
    function assertCurrent() {
      assertOwnerCurrent();
      if (signal?.aborted) throw Object.assign(new Error(denied.message), { code: denied.errorCode });
      caller!.assertCurrent();
    }
    assertCurrent();
    const read = () => db.client.queryOne<BotDmThreadAuthority>(botDmThreadAuthoritySql, [id]);
    const authority = await read();
    assertCurrent();
    if (!authority) return;
    return { client: db.client, assertCurrent, assertOwnerCurrent, authority, read, id };
  }

  return {
    async canUse(context) {
      return Boolean(await authorize(context));
    },
    async run(context, request, signal) {
      const scope = await authorize(context, signal);
      if (!scope) return denied;
      const { client, assertCurrent, authority, id } = scope;
      const { botId, rootSessionId, clearedAt } = authority;
      const deliver = async () => {
        const current = await scope.read();
        assertCurrent();
        return current?.botId === botId && current.rootSessionId === rootSessionId && current.clearedAt === clearedAt;
      };
      if (request.action === 'list') {
        const prefix = `dm-thread:${rootSessionId}:`;
        const rows = await client.query<{ sessionId: string; routeKey: string; createdAt: number }>(`
          SELECT link.session_id AS sessionId, link.route_key AS routeKey, link.created_at AS createdAt
          FROM bot_session_links link
          JOIN sessions topic ON topic.id = link.session_id
          JOIN messages anchor ON anchor.session_id = ? AND anchor.client_id = substr(link.route_key, length(?) + 1)
          WHERE link.bot_id = ? AND link.role = 'thread' AND link.archived_at IS NULL
            AND substr(link.route_key, 1, length(?)) = ?
            AND topic.source = 'bot' AND topic.status = 'active' AND topic.remote_host_id IS NULL
            AND ${botDmThreadAnchorVisibleSql('anchor')}
            AND (? IS NULL OR anchor.created_at > ?)
          ORDER BY link.created_at DESC, link.session_id
        `, [rootSessionId, prefix, botId, prefix, prefix, clearedAt, clearedAt]);
        if (!await deliver()) return denied;
        const threads = rows.flatMap(({ sessionId, routeKey, createdAt }) => {
          const root = parseBotDmThreadRouteKey(routeKey);
          return root ? [{ sessionId, rootClientId: root.rootClientId, createdAt }] : [];
        });
        return { ok: true, rootSessionId, threads };
      }

      const rootClientId = 'rootClientId' in request ? request.rootClientId
        : BOT_DM_THREAD_ANCHOR_PREFIX + createHash('sha256').update(JSON.stringify([rootSessionId, request.idempotencyKey])).digest('hex');
      try { botDmThreadRouteKey(rootSessionId, rootClientId); }
      catch { return { ok: false, errorCode: 'INVALID_ARGS', message: 'Invalid private topic root.' }; }
      const result = await ensureDmThread({ ...ports.createPorts(assertCurrent), client, assertCurrent,
        assertDeliveryCurrent: scope.assertOwnerCurrent, guard: assertCurrent }, {
        botId, rootSessionId, rootClientId, caller: { sessionId: id, clearedAt },
        ...('summary' in request ? { summary: request.summary } : {}),
      });
      if (!await deliver()) return denied;
      if (!result.ok) return result;
      return { ok: true, rootSessionId, thread: { sessionId: result.sessionId, rootClientId }, created: result.created };
    },
  };
}
