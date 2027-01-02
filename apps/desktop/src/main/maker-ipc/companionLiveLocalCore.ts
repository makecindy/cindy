import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { resolveTeammateStatus } from '@cindy/maker-shared/teammate-status';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { normalizeAskQuestions } from '@cindy/maker-shared/interaction';
import type {
  PluginCompanion, PluginCompanionHistory, PluginCompanionInteraction, PluginCompanionInteractionKind, PluginCompanionMessage, PluginCompanionReply,
} from '../../shared/pluginCompanions.js';
import { OWNER_ONLY_HOST_CONFIRMATION_TOOL_NAMES } from '../agent-app-update/constants.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import type { BotRemoteResourceSource } from '../localDb/ipc/bots.js';
import { visibleBotRemoteResourceSources } from '../localDb/ipc/botRemoteResourceProjection.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { readLatestMirrorRows, readMirrorRowsBefore } from '../companion-cloud/hostCore.js';
import { mirrorMessageText, type CompanionMirrorRow } from '../companion-cloud/mirror.js';
import { summarizeInteraction } from '../mcp-integrations/taskPhase.js';

export const PLUGIN_COMPANION_REPLY_MAX = 8000;
export const PLUGIN_COMPANION_MESSAGE_MAX = 2000;
const MIRROR_PAGE_ROWS = 100;
const OWNER_ONLY_TOOLS: ReadonlySet<string> = new Set([...OWNER_ONLY_HOST_CONFIRMATION_TOOL_NAMES, 'ghost_contribution_submit', 'ghost_cancel_plugin_review', 'ghost_delist_plugin', 'ghost_reply_to_review', 'ghost_mark_review_read']);

const unavailable = (): never => { throw Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' }); };
const notReady = (): never => { throw Object.assign(new Error('HOST_NOT_READY'), { code: 'HOST_NOT_READY' }); };
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export const interactionRef = (sessionId: string, requestId: string) =>
  createHash('sha256').update(`${sessionId}\n${requestId}`).digest('hex').slice(0, 32);

export function companionInteractionKind(raw: unknown): PluginCompanionInteractionKind {
  const request = record(raw);
  if (request.kind === 'ask_user_question') return normalizeAskQuestions(request.questions).length ? 'question' : 'other';
  if (request.kind === 'plan_review') return typeof request.plan === 'string' ? 'plan' : 'other';
  if (request.kind !== 'permission') return 'other';
  if (record(request.metadata).hostOwnedConfirmation !== undefined) return 'other';
  const tool = typeof request.toolName === 'string' ? request.toolName : '';
  return !tool || OWNER_ONLY_TOOLS.has(tool) || OWNER_ONLY_TOOLS.has(tool.split('__').pop() ?? '') ? 'other' : 'permission';
}

export interface CompanionView {
  companions: PluginCompanion[];
  sessions: Record<string, string>;
  conversations: Record<string, string>;
}

export interface CompanionLiveLocalPorts {
  listSources(): Promise<BotRemoteResourceSource[]>;
  candidates(sources: readonly BotRemoteResourceSource[]): Promise<ReadonlyMap<string, ReadonlyArray<SessionActivitySnapshot | undefined>>>;
  pending(sessionId: string): Array<{ request: unknown }>;
  flushMessages(): Promise<void>;
}

export function createCompanionLiveLocalCore(ports: CompanionLiveLocalPorts) {
  const localSources = async (guard: () => void) => {
    const sources = visibleBotRemoteResourceSources(await ports.listSources());
    guard();
    return sources.filter(source => companionHomes.isHomeHere(source.id));
  };
  const localSource = async (companionId: string, guard: () => void): Promise<BotRemoteResourceSource> =>
    (await localSources(guard)).find(source => source.id === companionId) ?? unavailable();

  const interactionsOf = (activity: SessionActivitySnapshot | undefined): Array<PluginCompanionInteraction & { sessionId: string }> => {
    if (activity?.phase !== 'needs-interaction') return [];
    return ports.pending(activity.sessionId).flatMap(({ request }) => {
      const summary = summarizeInteraction(request);
      if (!summary?.interactionId) return [];
      return [{ ref: interactionRef(activity.sessionId, summary.interactionId), kind: companionInteractionKind(request), title: summary.summary, sessionId: activity.sessionId }];
    });
  };

  const localView = async (guard: () => void): Promise<CompanionView> => {
    const sources = await localSources(guard);
    guard();
    const candidates = await ports.candidates(sources);
    guard();
    const view: CompanionView = { companions: [], sessions: {}, conversations: {} };
    for (const source of sources) {
      const live = candidates.get(source.id) ?? [];
      const activity = live[0];
      const interactions = live.flatMap(interactionsOf);
      for (const interaction of interactions) view.sessions[interaction.ref] = interaction.sessionId;
      if (source.canonicalSessionId) view.conversations[source.id] = source.canonicalSessionId;
      view.companions.push({
        id: source.id,
        name: source.name,
        description: source.description,
        home: { isSelf: true, online: true, deviceName: null },
        status: resolveTeammateStatus({ activities: [activity], unread: source.needsAttention }),
        activity: {
          phase: activity?.phase ?? 'idle',
          workingPhase: activity?.workingPhase ?? null,
          summary: activity?.currentActionSummary ?? null,
          startedAt: activity?.startedAtMs ?? null,
          lastActivityAt: activity?.lastActivityAtMs ?? null,
        },
        interactions: interactions.map(({ ref, kind, title }) => ({ ref, kind, title })),
        lastReplyAt: source.lastReplyAt ?? null,
      });
    }
    return view;
  };

  async function* conversationRows(sessionId: string, clearedAt: number | null, guard: () => void): AsyncGenerator<CompanionMirrorRow> {
    guard();
    let page = await readLatestMirrorRows(sessionId, MIRROR_PAGE_ROWS);
    for (;;) {
      guard();
      for (const row of page) {
        if (clearedAt != null && row.createdAt <= clearedAt) return;
        yield row;
      }
      if (page.length < MIRROR_PAGE_ROWS) return;
      guard();
      const last = page[page.length - 1]!;
      page = await readMirrorRowsBefore(sessionId, { createdAt: last.createdAt, id: last.id }, MIRROR_PAGE_ROWS);
    }
  }

  const flushedConversation = async (companionId: string, guard: () => void) => {
    const source = await localSource(companionId, guard);
    const sessionId = source.canonicalSessionId ?? unavailable();
    guard();
    await ports.flushMessages();
    guard();
    if (!companionHomes.isHomeHere(source.id)) unavailable();
    const db = getCurrentDbClientSnapshot()?.client.drizzle ?? notReady();
    const [session] = await db.select({ clearedAt: sessions.clearedAt }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    guard();
    return conversationRows(sessionId, session?.clearedAt ?? null, guard);
  };

  const localReply = async (companionId: string, guard: () => void): Promise<PluginCompanionReply | null> => {
    for await (const row of await flushedConversation(companionId, guard)) {
      guard();
      if (row.role !== 'assistant') continue;
      const replyText = mirrorMessageText(row, { placeholders: false });
      if (!replyText) continue;
      const chars = Array.from(replyText);
      return { text: chars.slice(0, PLUGIN_COMPANION_REPLY_MAX).join(''), createdAt: row.createdAt, truncated: chars.length > PLUGIN_COMPANION_REPLY_MAX };
    }
    return null;
  };

  const localHistory = async (companionId: string, limit: number, guard: () => void): Promise<PluginCompanionHistory> => {
    const messages: PluginCompanionMessage[] = [];
    let more = false;
    for await (const row of await flushedConversation(companionId, guard)) {
      guard();
      const text = mirrorMessageText(row);
      if (!text || (row.role !== 'user' && row.role !== 'assistant')) continue;
      if (messages.length === limit) { more = true; break; }
      const chars = Array.from(text);
      messages.push({ role: row.role, text: chars.slice(0, PLUGIN_COMPANION_MESSAGE_MAX).join(''), createdAt: row.createdAt, truncated: chars.length > PLUGIN_COMPANION_MESSAGE_MAX });
    }
    return { messages: messages.reverse(), more };
  };

  return { localSources, localView, localReply, localHistory };
}
