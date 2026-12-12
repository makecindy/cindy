import { createCompanionLiveReadCore } from './companionLiveReadCore.js';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { COMPANION_LIVE_CHANNEL, COMPANION_LIVE_VERSION, REMOTE_RESOURCE_LIST_CHANNEL } from '@cindy/device-link';
import { resolveTeammateStatus, TEAMMATE_STATUS_ORDER, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { answerKey, describePermissionAction, encodeMultiSelectAnswer, normalizeAskQuestions } from '@cindy/maker-shared/interaction';
import type { PluginCompanionAdapter } from '../cindy-brain/pluginCompanionSlot.js';
import type {
  PluginCompanion, PluginCompanionAnswer, PluginCompanionHistory, PluginCompanionInteraction, PluginCompanionInteractionDetail, PluginCompanionInteractionKind,
  PluginCompanionMessage, PluginCompanionReply,
} from '../../shared/pluginCompanions.js';
import type { BotReadIdentity } from '../../shared/botReadStateStorage.js';
import { OWNER_ONLY_HOST_CONFIRMATION_TOOL_NAMES } from '../agent-app-update/constants.js';
import { isSingleBotAvatarGrapheme } from '../../shared/botAvatarValue.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { listBotRemoteResourceSources, mergeHostReadPositions, type BotRemoteResourceSource } from '../localDb/ipc/bots.js';
import { visibleBotRemoteResourceSources } from '../localDb/ipc/botRemoteResourceProjection.js';
import { rosterBotActivityCandidates } from '../localDb/ipc/botRemoteResourceProvider.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { readLatestMirrorRows, readMirrorRowsBefore } from '../companion-cloud/host.js';
import { mirrorMessageText, type CompanionMirrorRow } from '../companion-cloud/mirror.js';
import { companionAvatarThumbnail } from '../agent-island/companionIdentity.js';
import { summarizeInteraction } from '../mcp-integrations/taskPhase.js';

export const PLUGIN_COMPANION_REPLY_MAX = 8000;
export { PLUGIN_COMPANION_HISTORY_MAX } from './companionLiveReadCore.js';
export const PLUGIN_COMPANION_MESSAGE_MAX = 2000;
const MIRROR_PAGE_ROWS = 100;
export const REMOTE_COMPANION_CACHE_MS = 800;
export const REMOTE_COMPANION_READ_TIMEOUT_MS = 4000;
const MAX_REMOTE_COMPANIONS = 200;
const MAX_TEXT = 200;
export const PLUGIN_COMPANION_PLAN_MAX = 20000;
const PREVIEW_MAX = 4000;
export const PLUGIN_COMPANION_CONFIRM_MAX = 1200;
const WHOLE_ARGUMENTS_MAX = 500;
const RESOLVE_INTERACTION_CHANNEL = 'maker:resolve-interaction';
const PENDING_INTERACTIONS_CHANNEL = 'maker:get-pending-interactions';
const OWNER_ONLY_TOOLS: ReadonlySet<string> = new Set([...OWNER_ONLY_HOST_CONFIRMATION_TOOL_NAMES, 'ghost_contribution_submit', 'ghost_cancel_plugin_review']);

const unavailable = (): never => { throw Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' }); };
const notReady = (): never => { throw Object.assign(new Error('HOST_NOT_READY'), { code: 'HOST_NOT_READY' }); };
const invalid = (): never => { throw Object.assign(new Error('INVALID_PARAMS'), { code: 'INVALID_PARAMS' }); };
const busy = (): never => { throw Object.assign(new Error('TASK_BUSY'), { code: 'TASK_BUSY' }); };
const allowInCindy = (): never => { throw Object.assign(new Error('ALLOW_IN_CINDY'), { code: 'ALLOW_IN_CINDY' }); };
const hash = (...parts: string[]) => createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32);
const interactionRef = (sessionId: string, requestId: string) => hash(sessionId, requestId);
const errorCode = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? /^\[([A-Z_]+)\]/.exec(error.message)?.[1] ?? '' : '';
};
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max = MAX_TEXT) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : '';
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const STATUSES: ReadonlySet<string> = new Set(TEAMMATE_STATUS_ORDER);
const KINDS: ReadonlySet<string> = new Set<PluginCompanionInteractionKind>(['question', 'permission', 'plan', 'other']);

export function companionInteractionKind(raw: unknown): PluginCompanionInteractionKind {
  const request = record(raw);
  if (request.kind === 'ask_user_question') return normalizeAskQuestions(request.questions).length ? 'question' : 'other';
  if (request.kind === 'plan_review') return typeof request.plan === 'string' ? 'plan' : 'other';
  if (request.kind !== 'permission') return 'other';
  if (record(request.metadata).hostOwnedConfirmation !== undefined) return 'other';
  const tool = typeof request.toolName === 'string' ? request.toolName : '';
  return !tool || OWNER_ONLY_TOOLS.has(tool) || OWNER_ONLY_TOOLS.has(tool.split('__').pop() ?? '') ? 'other' : 'permission';
}

function permissionShownWhole(action: string, input: unknown): boolean {
  if (action === 'command' || action === 'file-read') return true;
  if (action !== 'browser' && action !== 'plugin' && action !== 'mcp' && action !== 'tool') return false;
  if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) return false;
  return (JSON.stringify(input ?? {}, null, 2) ?? '').length <= WHOLE_ARGUMENTS_MAX;
}

export function companionInteractionDetail(raw: unknown, ref: string): PluginCompanionInteractionDetail {
  const request = record(raw);
  const kind = companionInteractionKind(raw);
  if (kind === 'question') {
    return {
      ref, kind,
      questions: normalizeAskQuestions(request.questions).slice(0, 20).map(question => ({
        question: text(question.question, 2000),
        header: question.header ? text(question.header) : null,
        options: (question.options ?? []).slice(0, 20).map(option => ({ label: text(option.label, 400), description: option.description ? text(option.description, 1000) : null })),
        multiSelect: question.multiSelect === true,
      })),
    };
  }
  if (kind === 'permission') {
    const toolName = text(request.toolName, 400);
    const action = describePermissionAction(toolName, record(request.input));
    return {
      ref, kind, action: action.kind === 'mcp' ? 'tool' : action.kind, tool: text(request.displayName, 400) || text(request.title, 400) || toolName,
      subject: action.subject ? text(action.subject, 400) : null, preview: text(action.preview, PREVIEW_MAX),
      allowHere: permissionShownWhole(action.kind, request.input) && Array.from(action.preview).length <= PLUGIN_COMPANION_CONFIRM_MAX,
    };
  }
  if (kind === 'plan') {
    const chars = Array.from(String(request.plan));
    return {
      ref, kind, plan: chars.slice(0, PLUGIN_COMPANION_PLAN_MAX).join(''), truncated: chars.length > PLUGIN_COMPANION_PLAN_MAX,
      allowHere: chars.length <= PLUGIN_COMPANION_CONFIRM_MAX,
    };
  }
  return { ref, kind, title: summarizeInteraction(raw)?.summary ?? null };
}

export function companionInteractionDecision(raw: unknown, answer: PluginCompanionAnswer): Record<string, unknown> {
  const request = record(raw);
  const kind = companionInteractionKind(raw);
  if (answer.kind !== kind) return invalid();
  if (answer.kind === 'permission') return { kind: 'permission', behavior: answer.decision };
  if (answer.kind === 'plan') {
    const feedback = answer.decision === 'deny' ? answer.feedback?.trim() : undefined;
    return { kind: 'plan_review', behavior: answer.decision, ...(feedback ? { reason: feedback } : {}) };
  }
  const questions = normalizeAskQuestions(request.questions);
  if (answer.answers.length !== questions.length) return invalid();
  const answers: Record<string, string> = {};
  questions.forEach((question, index) => {
    const { choices, text: own = '' } = answer.answers[index]!;
    const labels = new Set((question.options ?? []).map(option => option.label));
    if (choices.some(choice => !labels.has(choice)) || (!question.multiSelect && choices.length > 1)) invalid();
    const value = question.multiSelect ? encodeMultiSelectAnswer(question.options ?? [], new Set(choices), own) : own.trim() || choices[0] || '';
    if (!value || value === '[]') invalid();
    answers[answerKey(question)] = value;
  });
  return { kind: 'ask_user_question', answers };
}

const needsOwnerConfirmation = (answer: PluginCompanionAnswer) => answer.kind !== 'question' && answer.decision === 'allow';

export interface PluginCompanionAllowPrompt {
  ghostId: string;
  companion: string;
  detail: Extract<PluginCompanionInteractionDetail, { kind: 'permission' | 'plan' }>;
}

export interface PluginCompanionRemoteDeps {
  devices(): Promise<ReadonlyArray<{ deviceId: string; name: string; online: boolean; reachable: boolean }> | null>;
  invoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
  write?(deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
}

const NON_COMPANION_ROUTE_SEGMENTS = new Set(['list', 'roster', 'market', 'groups', 'remote']);
const isSafeCompanionRouteSegment = (value: string) =>
  value.length > 0 && value !== '.' && value !== '..' && !value.includes('\\');
const companionWindowRoute = (companionId: string, deviceId?: string): string | null => {
  if (!isSafeCompanionRouteSegment(companionId)) return null;
  if (deviceId !== undefined) {
    if (!isSafeCompanionRouteSegment(deviceId)) return null;
    return `/bots/remote/${encodeURIComponent(deviceId)}/${encodeURIComponent(companionId)}`;
  }
  if (NON_COMPANION_ROUTE_SEGMENTS.has(companionId)) return null;
  return `/bots/${encodeURIComponent(companionId)}`;
};

export interface PluginCompanionHostDeps {
  readPosition(identity: BotReadIdentity): Promise<number | undefined | null>;
  pending(sessionId: string): Array<{ request: unknown }>;
  openSession(sessionId: string, deviceId?: string): void;
  openSessionInNewWindow?(sessionId: string, deviceId?: string): void;
  flushMessages(): Promise<void>;
  resolve?(requestId: string, decision: Record<string, unknown>): boolean;
  confirmAllow?(prompt: PluginCompanionAllowPrompt): Promise<boolean>;
  remote?: PluginCompanionRemoteDeps;
  now?: () => number;
}

interface CompanionView {
  companions: PluginCompanion[];
  sessions: Record<string, string>;
  conversations: Record<string, string>;
}

interface RemoteHomeView extends CompanionView {
  reachable: boolean;
  live: boolean;
}

const offlineCompanion = (id: string, name: string, deviceName: string | null): PluginCompanion => ({
  id, name, description: '', home: { isSelf: false, online: false, deviceName }, status: 'offline',
  activity: { phase: 'unknown', workingPhase: null, summary: null, startedAt: null, lastActivityAt: null },
  interactions: [], lastReplyAt: null,
});

function parseRemoteCompanion(value: unknown, deviceName: string | null): PluginCompanion | null {
  const item = record(value);
  const activity = record(item.activity);
  const id = text(item.id, 256);
  const status = typeof item.status === 'string' && STATUSES.has(item.status) ? item.status as TeammateStatus : null;
  if (!id || !status) return null;
  const interactions = (Array.isArray(item.interactions) ? item.interactions : []).flatMap((raw): PluginCompanionInteraction[] => {
    const interaction = record(raw);
    const ref = text(interaction.ref, 64);
    const kind = KINDS.has(String(interaction.kind)) ? interaction.kind as PluginCompanionInteractionKind : 'other';
    return ref ? [{ ref, kind, title: typeof interaction.title === 'string' ? text(interaction.title, 400) : null }] : [];
  }).slice(0, 20);
  return {
    id,
    name: text(item.name),
    description: text(item.description, 400),
    home: { isSelf: false, online: true, deviceName },
    status,
    activity: {
      phase: text(activity.phase, 64) || 'unknown',
      workingPhase: typeof activity.workingPhase === 'string' ? text(activity.workingPhase, 64) : null,
      summary: typeof activity.summary === 'string' ? text(activity.summary, 400) : null,
      startedAt: time(activity.startedAt),
      lastActivityAt: time(activity.lastActivityAt),
    },
    interactions,
    lastReplyAt: time(item.lastReplyAt),
  };
}

const stringMap = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(record(value)).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''));

function parseTeammateList(value: unknown, deviceName: string | null): CompanionView {
  const response = record(value);
  const conversations: Record<string, string> = {};
  const companions = (Array.isArray(response.items) ? response.items : []).slice(0, MAX_REMOTE_COMPANIONS).flatMap((raw): PluginCompanion[] => {
    const item = record(raw);
    const ref = record(item.ref);
    const display = record(item.display);
    const id = text(ref.id, 256);
    if (ref.collectionId !== 'teammates' || !id) return [];
    const phase = text(record(display.teammateActivity).phase, 64) || 'idle';
    const generation = record(display.generation);
    const attention = Array.isArray(display.badges) && display.badges.length > 0;
    const link = (Array.isArray(item.links) ? item.links : []).map(record)
      .find(entry => entry.rel === 'conversation' && record(entry.target).kind === 'session');
    const sessionId = text(record(link?.target).sessionId, 256);
    if (sessionId) conversations[id] = sessionId;
    return [{
      id, name: text(display.title), description: text(display.subtitle, 400),
      home: { isSelf: false, online: true, deviceName },
      status: resolveTeammateStatus({ activities: [{ phase }], unread: attention || phase === 'completed' }),
      activity: {
        phase, workingPhase: phase === 'running' && typeof generation.phase === 'string' ? text(generation.phase, 64) : null,
        summary: null, startedAt: time(generation.startedAt), lastActivityAt: time(display.timestamp),
      },
      interactions: [], lastReplyAt: time(display.lastReplyAt) || null,
    }];
  });
  return { companions, sessions: {}, conversations };
}

export function createPluginCompanionHost(deps: PluginCompanionHostDeps) {
  const now = deps.now ?? Date.now;
  const localSources = async (guard: () => void) => {
    const sources = visibleBotRemoteResourceSources(await listBotRemoteResourceSources());
    guard();
    return sources.filter(source => companionHomes.isHomeHere(source.id));
  };
  const localSource = async (companionId: string, guard: () => void): Promise<BotRemoteResourceSource> =>
    (await localSources(guard)).find(source => source.id === companionId) ?? unavailable();

  const interactionsOf = (activity: SessionActivitySnapshot | undefined): Array<PluginCompanionInteraction & { sessionId: string }> => {
    if (activity?.phase !== 'needs-interaction') return [];
    return deps.pending(activity.sessionId).flatMap(({ request }) => {
      const summary = summarizeInteraction(request);
      if (!summary?.interactionId) return [];
      return [{ ref: interactionRef(activity.sessionId, summary.interactionId), kind: companionInteractionKind(request), title: summary.summary, sessionId: activity.sessionId }];
    });
  };

  const localView = async (guard: () => void): Promise<CompanionView> => {
    const sources = await localSources(guard);
    const candidates = await rosterBotActivityCandidates(sources);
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
    let page = await readLatestMirrorRows(sessionId, MIRROR_PAGE_ROWS);
    for (;;) {
      guard();
      for (const row of page) {
        if (clearedAt != null && row.createdAt <= clearedAt) return;
        yield row;
      }
      if (page.length < MIRROR_PAGE_ROWS) return;
      const last = page[page.length - 1]!;
      page = await readMirrorRowsBefore(sessionId, { createdAt: last.createdAt, id: last.id }, MIRROR_PAGE_ROWS);
    }
  }

  const localReply = async (companionId: string, guard: () => void): Promise<PluginCompanionReply | null> => {
    const source = await localSource(companionId, guard);
    const sessionId = source.canonicalSessionId ?? unavailable();
    await deps.flushMessages();
    guard();
    const db = getCurrentDbClientSnapshot()?.client.drizzle ?? notReady();
    const [session] = await db.select({ clearedAt: sessions.clearedAt }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    for await (const row of conversationRows(sessionId, session?.clearedAt ?? null, guard)) {
      if (row.role !== 'assistant') continue;
      const replyText = mirrorMessageText(row, { placeholders: false });
      if (!replyText) continue;
      const chars = Array.from(replyText);
      return { text: chars.slice(0, PLUGIN_COMPANION_REPLY_MAX).join(''), createdAt: row.createdAt, truncated: chars.length > PLUGIN_COMPANION_REPLY_MAX };
    }
    return null;
  };

  const localHistory = async (companionId: string, limit: number, guard: () => void): Promise<PluginCompanionHistory> => {
    const source = await localSource(companionId, guard);
    const sessionId = source.canonicalSessionId ?? unavailable();
    await deps.flushMessages();
    guard();
    const db = getCurrentDbClientSnapshot()?.client.drizzle ?? notReady();
    const [session] = await db.select({ clearedAt: sessions.clearedAt }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    const messages: PluginCompanionMessage[] = [];
    let more = false;
    for await (const row of conversationRows(sessionId, session?.clearedAt ?? null, guard)) {
      const text = mirrorMessageText(row);
      if (!text || (row.role !== 'user' && row.role !== 'assistant')) continue;
      if (messages.length === limit) { more = true; break; }
      const chars = Array.from(text);
      messages.push({ role: row.role, text: chars.slice(0, PLUGIN_COMPANION_MESSAGE_MAX).join(''), createdAt: row.createdAt, truncated: chars.length > PLUGIN_COMPANION_MESSAGE_MAX });
    }
    return { messages: messages.reverse(), more };
  };

  const remoteActors = (exclude: ReadonlySet<string>) => {
    const view = companionHomes.snapshot();
    const byHome = new Map<string, Array<{ id: string; name: string }>>();
    if (!view.enabled) return byHome;
    for (const actor of view.actors) {
      if (!actor.homeDeviceId || actor.homeDeviceId === view.selfDeviceId || exclude.has(actor.externalId)) continue;
      byHome.set(actor.homeDeviceId, [...(byHome.get(actor.homeDeviceId) ?? []), { id: actor.externalId, name: actor.name }]);
    }
    return byHome;
  };

  const homeCache = new Map<string, { at: number; view: Promise<RemoteHomeView> }>();
  const unreachableHome = (): RemoteHomeView => ({ companions: [], sessions: {}, conversations: {}, reachable: false, live: false });

  const fetchHome = async (deviceId: string, deviceName: string): Promise<RemoteHomeView> => {
    const remote = deps.remote ?? notReady();
    try {
      const value = record(await remote.invoke(deviceId, COMPANION_LIVE_CHANNEL, [{ version: COMPANION_LIVE_VERSION, kind: 'list' }]));
      const companions = (Array.isArray(value.companions) ? value.companions : []).slice(0, MAX_REMOTE_COMPANIONS)
        .flatMap(item => parseRemoteCompanion(item, deviceName) ?? []);
      return { companions, sessions: stringMap(value.sessions), conversations: stringMap(value.conversations), reachable: true, live: true };
    } catch (error) {
      if (errorCode(error) !== 'CHANNEL_NOT_ALLOWED') throw error;
    }
    const list = await remote.invoke(deviceId, REMOTE_RESOURCE_LIST_CHANNEL, [{
      client: { protocolVersion: 1, primitives: ['status', 'session-link'] }, collectionId: 'teammates', limit: MAX_REMOTE_COMPANIONS,
    }]);
    return { ...parseTeammateList(list, deviceName), reachable: true, live: false };
  };

  const readHome = (deviceId: string, deviceName: string, fresh = false): Promise<RemoteHomeView> => {
    const cached = homeCache.get(deviceId);
    if (!fresh && cached && now() - cached.at < REMOTE_COMPANION_CACHE_MS) return cached.view;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const view = Promise.race([
      fetchHome(deviceId, deviceName),
      new Promise<RemoteHomeView>(resolve => { timer = setTimeout(() => resolve(unreachableHome()), REMOTE_COMPANION_READ_TIMEOUT_MS); }),
    ]).catch(unreachableHome).finally(() => clearTimeout(timer));
    homeCache.set(deviceId, { at: now(), view });
    return view;
  };

  const homeDevices = async (guard: () => void) => {
    const devices = deps.remote ? await deps.remote.devices().catch(() => null) : null;
    guard();
    return new Map((devices ?? []).map(device => [device.deviceId, device]));
  };

  const remoteHome = async (companionId: string, guard: () => void) => {
    const [deviceId] = [...remoteActors(new Set())].find(([, actors]) => actors.some(actor => actor.id === companionId)) ?? unavailable();
    const device = (await homeDevices(guard)).get(deviceId);
    return device?.online && device.reachable ? device : unavailable();
  };

  const isLocal = async (companionId: string, guard: () => void) =>
    (await localSources(guard)).some(source => source.id === companionId);

  interface FoundRequest { requestId: string; request: unknown; companion: string; device?: { deviceId: string; name: string } }
  const matching = (sessionId: string, ref: string, entries: unknown[]) =>
    entries.map(entry => record(entry).request).find(request => {
      const requestId = text(record(request).requestId, 512);
      return !!requestId && interactionRef(sessionId, requestId) === ref;
    });

  const localRequest = async (companionId: string, ref: string, guard: () => void): Promise<FoundRequest> => {
    const view = await localView(guard);
    const owner = view.companions.find(item => item.id === companionId);
    const sessionId = view.sessions[ref];
    if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
    const request = matching(sessionId, ref, deps.pending(sessionId)) ?? unavailable();
    return { requestId: text(record(request).requestId, 512), request, companion: owner.name };
  };

  const remoteRequest = async (companionId: string, ref: string, guard: () => void): Promise<FoundRequest> => {
    const device = await remoteHome(companionId, guard);
    const view = await readHome(device.deviceId, device.name, true);
    guard();
    const owner = view.companions.find(item => item.id === companionId);
    const sessionId = view.sessions[ref];
    if (!view.reachable || !sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
    let pending: unknown;
    try {
      pending = await (deps.remote ?? notReady()).invoke(device.deviceId, PENDING_INTERACTIONS_CHANNEL, [sessionId]);
    } catch (error) {
      throw errorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
    }
    guard();
    const request = matching(sessionId, ref, Array.isArray(pending) ? pending : []) ?? unavailable();
    return { requestId: text(record(request).requestId, 512), request, companion: owner.name, device };
  };

  const findRequest = async (companionId: string, ref: string, guard: () => void) =>
    await isLocal(companionId, guard) ? localRequest(companionId, ref, guard) : remoteRequest(companionId, ref, guard);

  let confirming = false;

  const adapter: PluginCompanionAdapter = {
    async list(guard) {
      const local = await localView(guard);
      const byHome = remoteActors(new Set(local.companions.map(companion => companion.id)));
      const devices = byHome.size ? await homeDevices(guard) : null;
      const homes = await Promise.all([...byHome].map(async ([deviceId, actors]) => {
        const device = devices?.get(deviceId);
        const view = device?.online && device.reachable ? await readHome(deviceId, device.name) : unreachableHome();
        return { deviceId, actors, view, deviceName: device?.name ?? null };
      }));
      guard();
      const localPositions = await Promise.all(local.companions.map(({ id }) => deps.readPosition({ kind: 'bot', id })));
      guard();
      const localReadAt = mergeHostReadPositions(new Map(local.companions.flatMap(({ id }, index) => {
        const readAt = localPositions[index];
        return readAt == null ? [] : [[id, readAt] as const];
      })));
      const localCompanions = local.companions.map((companion, index) => {
        const readAt = localReadAt.get(companion.id);
        return localPositions[index] === null ? companion : {
          ...companion, unread: readAt !== undefined && (companion.lastReplyAt ?? 0) > readAt,
        };
      });
      const remote = await Promise.all(homes.flatMap(({ deviceId, actors, view, deviceName }) => actors.map(async (actor) => {
        if (!view.reachable) return offlineCompanion(actor.id, actor.name, deviceName);
        const companion = view.companions.find(item => item.id === actor.id);
        if (!companion) return null;
        const readAt = await deps.readPosition({ kind: 'remote-bot', deviceId, botId: actor.id });
        return {
          ...companion, name: companion.name || actor.name,
          ...(readAt !== null && companion.lastReplyAt !== null ? {
            unread: readAt !== undefined && companion.lastReplyAt > readAt,
          } : {}),
        };
      })));
      guard();
      return [...localCompanions, ...remote.filter(companion => companion !== null)];
    },

    async avatar(companionId, guard) {
      const local = (await localSources(guard)).find(source => source.id === companionId);
      const view = companionHomes.snapshot();
      const actor = local ? null : view.actors.find(item => item.externalId === companionId && item.homeDeviceId !== view.selfDeviceId);
      if (!local && !actor) return unavailable();
      const avatar = (local?.avatar ?? actor?.avatar ?? '').trim();
      const name = local?.name ?? actor?.name ?? '';
      const fallback = isSingleBotAvatarGrapheme(avatar) ? avatar : Array.from(name.trim())[0] ?? '?';
      const jpeg = avatar && !isSingleBotAvatarGrapheme(avatar) ? await companionAvatarThumbnail(avatar, actor?.homeDeviceId ?? null) : undefined;
      guard();
      return { src: jpeg ? `data:image/jpeg;base64,${jpeg}` : null, fallback };
    },

    async reply(companionId, guard) {
      if (await isLocal(companionId, guard)) return localReply(companionId, guard);
      const device = await remoteHome(companionId, guard);
      try {
        const value = record(await (deps.remote ?? notReady()).invoke(device.deviceId, COMPANION_LIVE_CHANNEL,
          [{ version: COMPANION_LIVE_VERSION, kind: 'reply', companionId }]));
        guard();
        const reply = record(value.reply);
        const createdAt = time(reply.createdAt);
        if (typeof reply.text !== 'string' || createdAt === null) return null;
        const chars = Array.from(reply.text);
        return { text: chars.slice(0, PLUGIN_COMPANION_REPLY_MAX).join(''), createdAt, truncated: reply.truncated === true || chars.length > PLUGIN_COMPANION_REPLY_MAX };
      } catch (error) {
        if (errorCode(error) === 'CHANNEL_NOT_ALLOWED') return null;
        throw errorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
      }
    },

    async open(companionId, ref, guard, options) {
      const openTarget = (sessionId: string, deviceId?: string, canonicalConversation = false) => {
        if (options?.newWindow && deps.openSessionInNewWindow) {
          const route = canonicalConversation ? companionWindowRoute(companionId, deviceId) : null;
          if (route) deps.openSessionInNewWindow(route);
          else if (deviceId !== undefined) deps.openSessionInNewWindow(sessionId, deviceId);
          else deps.openSessionInNewWindow(sessionId);
          return;
        }
        if (deviceId !== undefined) deps.openSession(sessionId, deviceId);
        else deps.openSession(sessionId);
      };
      if (await isLocal(companionId, guard)) {
        const view = await localView(guard);
        const canonicalSessionId = view.conversations[companionId];
        if (ref !== undefined) {
          const sessionId = view.sessions[ref];
          const owner = view.companions.find(item => item.id === companionId);
          if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
          openTarget(sessionId, undefined, sessionId === canonicalSessionId);
          return;
        }
        openTarget(canonicalSessionId ?? unavailable(), undefined, true);
        return;
      }
      const device = await remoteHome(companionId, guard);
      const view = await readHome(device.deviceId, device.name, true);
      guard();
      if (!view.reachable) return unavailable();
      const canonicalSessionId = view.conversations[companionId];
      if (ref !== undefined) {
        const owner = view.companions.find(item => item.id === companionId);
        const sessionId = view.sessions[ref];
        if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
        openTarget(sessionId, device.deviceId, sessionId === canonicalSessionId);
        return;
      }
      openTarget(canonicalSessionId ?? unavailable(), device.deviceId, true);
    },

    async history(companionId, limit, guard) {
      if (await isLocal(companionId, guard)) return localHistory(companionId, limit, guard);
      const device = await remoteHome(companionId, guard);
      try {
        const value = record(await (deps.remote ?? notReady()).invoke(device.deviceId, COMPANION_LIVE_CHANNEL,
          [{ version: COMPANION_LIVE_VERSION, kind: 'history', companionId, limit }]));
        guard();
        const history = record(value.history);
        if (!Array.isArray(history.messages)) return null;
        const messages = history.messages.slice(-limit).flatMap((raw): PluginCompanionMessage[] => {
          const item = record(raw);
          const createdAt = time(item.createdAt);
          if ((item.role !== 'user' && item.role !== 'assistant') || typeof item.text !== 'string' || createdAt === null) return [];
          const chars = Array.from(item.text);
          return [{ role: item.role, text: chars.slice(0, PLUGIN_COMPANION_MESSAGE_MAX).join(''), createdAt, truncated: item.truncated === true || chars.length > PLUGIN_COMPANION_MESSAGE_MAX }];
        });
        return { messages, more: history.more === true || history.messages.length > limit };
      } catch (error) {
        if (['CHANNEL_NOT_ALLOWED', 'INVALID_PARAMS'].includes(errorCode(error))) return null;
        throw errorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
      }
    },

    async interaction(companionId, ref, guard) {
      const found = await findRequest(companionId, ref, guard);
      return companionInteractionDetail(found.request, ref);
    },

    async answer(companionId, ref, answer, ctx) {
      const found = await findRequest(companionId, ref, ctx.guard);
      const decision = companionInteractionDecision(found.request, answer);
      if (needsOwnerConfirmation(answer)) {
        const confirmAllow = deps.confirmAllow ?? notReady();
        const detail = companionInteractionDetail(found.request, ref) as PluginCompanionAllowPrompt['detail'];
        if (!detail.allowHere) return allowInCindy();
        if (confirming) return busy();
        confirming = true;
        const shown = JSON.stringify(found.request);
        let allowed: boolean;
        try {
          allowed = await confirmAllow({ ghostId: ctx.ghostId, companion: found.companion, detail });
        } finally {
          confirming = false;
        }
        ctx.guard();
        if (!allowed) return { answered: false };
        const again = await findRequest(companionId, ref, ctx.guard);
        if (again.requestId !== found.requestId || JSON.stringify(again.request) !== shown) return unavailable();
      }
      if (!found.device) {
        if (!(deps.resolve ?? notReady())(found.requestId, decision)) return unavailable();
        return { answered: true };
      }
      const write = deps.remote?.write ?? notReady();
      let result: unknown;
      try {
        result = await write(found.device.deviceId, RESOLVE_INTERACTION_CHANNEL, [found.requestId, decision]);
      } catch (error) {
        throw errorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
      }
      ctx.guard();
      if (record(result).accepted !== true) return unavailable();
      return { answered: true };
    },
  };

  return {
    ...adapter,
    serveRemote: createCompanionLiveReadCore({ localView, localReply, localHistory, invalid }),
  };
}

export type PluginCompanionHost = ReturnType<typeof createPluginCompanionHost>;
