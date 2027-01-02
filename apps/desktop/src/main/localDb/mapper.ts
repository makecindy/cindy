import { isBoundInboxSession } from '../hook-control/inboxBinding.js';
import { normalizePrTrigger } from '@cindy/maker-scheduler/pr-trigger';
import { projectHandoffPreview } from '../maker-ipc/agentHandoff.js';

import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { getImSidebarSessionChannel } from '@cindy/maker-shared/session-list';
import { parseTurnInboxPolicy } from '@cindy/maker-shared/live-task-priority';
import { getHostAutoContinuePending, getHostInterruptedTurnStartedAt } from './sessionInterruptionBoot';
import { readTaskMoveStateSafely } from '../task-migration/moveFence';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { parsePluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { PLUGIN_PAGE_ACTIVITY_PHASES, PLUGIN_PAGE_LIST_TEXT_MAX_CHARS, type PluginPageActivityPhase } from '@cindy/plugin-protocol';
import { projectMcpAppHistory } from '../mcp-apps/history.js';
import { markdownPreviewText } from '../../shared/markdownPreviewText.js';
import {
  parseOrcaRemoteLead,
  serializeOrcaRemoteLead,
  type OrcaRemoteLead,
} from '../../shared/orcaRemoteWorker.js';
import {
  parseSessionCreatedBy,
  serializeSessionCreatedBy,
  type SessionCreatedBy,
} from '../../shared/sessionOrigin.js';

import type {
  sessions,
  messages,
  schedules,
  projectAutomationConsents,
  scheduleRuns,
} from './schema';
import type {
  Session,
  UsageHistorySession,
  SessionStatus,
  Message,
  MessageRole,
  AgentKind,
  AgentMeta,
  OrcaRole,
  WorkspaceKind,
} from '../../renderer/lib/ccAgent.types';
import type { Effort, PermissionMode } from '../../renderer/lib/userPreferences.types';
import type {
  Schedule,
  ScheduleRun,
  ScheduleStatus,
  RunStatus,
  AgentKind as SchedulerAgentKind,
  ScriptExecutionConfig,
  ScheduleWebhookTrigger,
  ScriptCapability,
  PreRunHookRunResult,
  PreRunPluginFailureAction,
  ScheduleGroupDelivery,
} from '@cindy/maker-scheduler';
import type { ScheduleResidentConfig } from '@cindy/maker-scheduler';
import { normalizeScheduleResidentConfig } from '@cindy/maker-scheduler/types';
import { normalizeScheduleWebhookSource, type ScheduleWebhookSource } from '@cindy/maker-scheduler/webhook-formats';
import { normalizeSessionSource } from '../../shared/sessionSource.js';
import type { SessionSource } from '../../shared/sessionSource.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { isSyntheticTriggerText } from '../../shared/interruptedTurn.js';
import {
  isOrcaCommunicationObject,
  isSerializedUserContentEnvelope,
  isStructuredAssistantContentObject,
  isStructuredContentBlockArray,
  isStructuredUserContentObject,
  isValidJsonString,
} from '../../shared/messageContentShape.js';
import {
  addRegionalMoney,
  addCompatibleRegionalMoney,
  mixedEstimateAmounts,
  asValueEstimateMoney,
  legacyUsdMoney,
  normalizeRegionalMoney,
  usdMoney,
  zeroUsageMoney,
} from '../../shared/regionalMoney.js';

type SessionRow = typeof sessions.$inferSelect;
type SessionInsert = typeof sessions.$inferInsert;
type SessionUsageRow = Pick<
  SessionRow,
  | 'id'
  | 'title'
  | 'model'
  | 'providerId'
  | 'totalTokenUsage'
  | 'contextTokens'
  | 'contextWindow'
  | 'userSendAt'
  | 'updatedAt'
>;

export function persistableSessionEffort(effort: unknown): SessionInsert['effort'] | undefined {
  if (typeof effort !== 'string') return undefined;
  const trimmed = effort.trim();
  return trimmed ? (trimmed as SessionInsert['effort']) : undefined;
}

type MessageRow = typeof messages.$inferSelect;
type MessageInsert = typeof messages.$inferInsert;
type ScheduleRow = typeof schedules.$inferSelect;
type ScheduleInsert = typeof schedules.$inferInsert;
type ProjectAutomationConsentRow = typeof projectAutomationConsents.$inferSelect;
type ProjectAutomationConsentInsert = typeof projectAutomationConsents.$inferInsert;
type ScheduleRunRow = typeof scheduleRuns.$inferSelect;
type ScheduleRunInsert = typeof scheduleRuns.$inferInsert;

type SessionRuntimeFields = Pick<Session, 'id' | 'agentKind' | 'agentDeviceId' | 'model' | 'providerId' | 'effort' | 'fastMode'> & {
  scheduledModelBaseline?: string | null;
  pendingModelChoice?: string | null;
  sdkSessionId?: string | null;
};
export type SessionRuntimeProjector = (session: SessionRuntimeFields) => Partial<Session>;
let sessionRuntimeProjector: SessionRuntimeProjector | null = null;

export function setSessionRuntimeProjector(projector: SessionRuntimeProjector | null): void {
  sessionRuntimeProjector = projector;
}

export function projectSessionRuntimeFields(session: SessionRuntimeFields): Partial<Session> {
  return sessionRuntimeProjector?.(session) ?? {};
}

export type SessionRowWithCount = SessionRow & {
  preparedPreview?: string | null;
  archivedSchedule?: import('@cindy/maker-shared/session-list').RemoteSessionListSessionLike['archivedSchedule'];
  orcaLeadSessionId?: string | null;
  pluginSessionJson?: string | null;
  imChannel?: string | null;
  companion?: Session['companion'];
  tags?: import('@cindy/maker-shared').TaskTag[];
  messageCount: number;
  latestMessageContent?: string | null;
  latestMessageExtract?: string | null;
  latestMessageRole?: string | null;
};

const PREVIEW_MAX_CHARS = 140;
const PREVIEW_CONTENT_BOUND_CHARS = 4096;
const PREVIEW_CACHE_ENTRIES = 4096;
const plainPreviewCache = new Map<string, string | null>();

export function finalizePlainPreview(
  text: string | null | undefined,
  role: string | null | undefined,
): string | null {
  if (!text) return null;
  const key = text.length <= PREVIEW_CONTENT_BOUND_CHARS
    ? `${role === 'assistant' ? 'assistant' : 'plain'}:${text}`
    : null;
  if (key !== null && plainPreviewCache.has(key)) {
    const cached = plainPreviewCache.get(key)!;
    plainPreviewCache.delete(key);
    plainPreviewCache.set(key, cached);
    return cached;
  }
  const preview = computePlainPreview(text, role);
  if (key !== null) {
    plainPreviewCache.set(key, preview);
    if (plainPreviewCache.size > PREVIEW_CACHE_ENTRIES) {
      plainPreviewCache.delete(plainPreviewCache.keys().next().value!);
    }
  }
  return preview;
}

function computePlainPreview(text: string, role: string | null | undefined): string | null {
  let next = text;
  if (isSyntheticTriggerText(next)) return null;
  if (role === 'assistant') next = stripInternalWebCitations(next);
  const collapsed = markdownPreviewText(next, { maxChars: PREVIEW_MAX_CHARS });
  if (!collapsed) return null;
  return collapsed.length > PREVIEW_MAX_CHARS ? collapsed.slice(0, PREVIEW_MAX_CHARS) : collapsed;
}

export function extractMessagePreview(
  raw: string | null | undefined,
  role: string | null | undefined,
): string | null {
  if (!raw) return null;
  let text: string | null = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'string') {
      text = raw === raw.trim() ? parsed : raw;
    } else if (role === 'user') {
      if (isStructuredUserContentObject(parsed)) {
        if (typeof parsed.text === 'string') text = parsed.text;
      } else if (!isStructuredContentBlockArray(parsed) && !isOrcaCommunicationObject(parsed)) {
        text = raw;
      }
    } else if (role === 'assistant') {
      if (!isStructuredAssistantContentObject(parsed) && !isStructuredContentBlockArray(parsed)) {
        text = raw;
      }
    }
  } catch {
    text = raw;
  }
  return finalizePlainPreview(text, role);
}

export function boundSerializedMessageContent(
  raw: string | null | undefined,
  maxChars = PREVIEW_CONTENT_BOUND_CHARS,
): string | null | undefined {
  if (raw == null || raw.length <= maxChars) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'string') {
      return raw === raw.trim() ? JSON.stringify(parsed.slice(0, maxChars)) : raw.slice(0, maxChars);
    }
    if (isStructuredUserContentObject(parsed)) {
      if (typeof parsed.text === 'string') {
        return JSON.stringify({
          ...parsed,
          text: parsed.text.length > maxChars ? parsed.text.slice(0, maxChars) : parsed.text,
        });
      }
    }
    return raw;
  } catch {
    return raw.slice(0, maxChars);
  }
}

export function sessionToCamel(row: SessionRowWithCount): Session {
  const legacyMoney = row.totalCostUsd > 0 ? { ...legacyUsdMoney(row.totalCostUsd), approximate: !!row.totalCostUsdIsApproximate } : undefined;
  const currentMoney =
    row.totalCostCurrency && row.totalCostAmount > 0
      ? normalizeRegionalMoney({
          amount: row.totalCostAmount,
          currency: row.totalCostCurrency,
          approximate: row.totalCostIsApproximate,
          kind: 'actual-cost',
        })
      : undefined;
  const totalMoney =
    legacyMoney && currentMoney
      ? legacyMoney.currency === currentMoney.currency
        ? addRegionalMoney([legacyMoney, currentMoney])
        : currentMoney
      : (currentMoney ?? legacyMoney ?? zeroUsageMoney());
  const legacyUsdProjection =
    row.totalCostUsd + (row.totalCostCurrency === 'USD' ? row.totalCostAmount : 0);
  const pageMetadata = row.source === 'plugin-page' && row.pluginSessionJson
    ? JSON.parse(row.pluginSessionJson) as { hoverText?: unknown; phase?: unknown } : null;
  const pluginSession = parsePluginSessionSource(pageMetadata);
  const source = row.source === 'side-chat' && row.sideChatPromoted ? 'desktop' : normalizeSessionSource(row.source);
  const imChannel = getImSidebarSessionChannel({ source, imChannel: row.imChannel, companion: row.companion });
  const base: Session & { lastUserTurnFromAutomation: false } = {
    id: row.id,
    ...(pluginSession ? { pluginSession } : {}),
    ...(typeof pageMetadata?.hoverText === 'string' && pageMetadata.hoverText.length <= PLUGIN_PAGE_LIST_TEXT_MAX_CHARS
      ? { pluginPageHoverText: pageMetadata.hoverText } : {}),
    ...((PLUGIN_PAGE_ACTIVITY_PHASES as readonly unknown[]).includes(pageMetadata?.phase)
      ? { pluginPageActivityPhase: pageMetadata?.phase as PluginPageActivityPhase } : {}),
    ...(row.companion ? { companion: row.companion } : {}),
    ...(row.tags ? { tags: row.tags } : {}),
    userId: '',
    title: row.title,
    workingDir: row.workingDir,
    projectDir: row.projectDir,
    workspaceKind: normalizeWorkspaceKind(row.workspaceKind),
    model: row.model,
    effort: row.effort as Effort,
    permissionMode: row.permissionMode as PermissionMode,
    providerId: row.providerId,
    status: row.status as SessionStatus,
    sdkSessionId: row.sdkSessionId,
    totalTokenUsage: row.totalTokenUsage,
    totalCostUsd: legacyUsdProjection,
    ...(row.totalCostUsdIsApproximate && { totalCostUsdIsApproximate: true }),
    totalMoney,
    contextTokens: row.contextTokens,
    contextWindow: row.contextWindow,
    fastMode: (row.fastMode ?? false),
    planModeEnabled: !!row.planModeEnabled,
    clearedAt: msToIso(row.clearedAt),
    pinnedAt: msToIso(row.pinnedAt),
    snoozedUntil: msToIso(row.snoozedUntil),
    snoozedAt: msToIso(row.snoozedAt),
    archivedAt: msToIso(row.archivedAt),
    inboxHandledAt: msToIso(row.inboxHandledAt),
    ...(isBoundInboxSession(row) ? { imInboxBound: true } : {}),
    hiddenAt: msToIso(row.hiddenAt),
    notificationsMuted: !!row.notificationsMuted,
    userSendAt: msToIso(row.userSendAt),
    lastActivityAt: msToIso(row.lastActivityAt),
    agentKind: row.agentKind as AgentKind,
    source,
    lastUserTurnFromAutomation: false,
    ...(imChannel ? { imChannel } : {}),
    ...(row.source === 'side-chat' && row.sideChatPromoted && { sideChatPromoted: true as const }),
    ...(row.archivedSchedule !== undefined ? { archivedSchedule: row.archivedSchedule } : {}),
    ...(row.orcaLeadSessionId ? { orcaLeadSessionId: row.orcaLeadSessionId } : {}),
    orcaRole: row.orcaRole as OrcaRole | null,
    parentSessionId: row.parentSessionId,
    forkedAtMessageId: row.forkedAtMessageId,
    worktreePath: row.worktreePath,
    usedProjectContext: !!row.usedProjectContext,
    extraDirs: safeParseStringArray(row.extraDirs),
    writableDirs: safeParseStringArray(row.writableDirs),
    remoteHostId: row.remoteHostId ?? null,
    agentDeviceId: row.agentDeviceId ?? null,
    orcaRemoteLead: parseOrcaRemoteLead(row.orcaRemoteLead ?? null),
    createdBySession: parseSessionCreatedBy(row.createdBySession ?? null),
    activeTurnStartedAt: row.activeTurnStartedAt ?? null,
    lastTurnEndedAt: row.lastTurnEndedAt ?? null,
    lastTurnInboxPolicy: parseTurnInboxPolicy(row.lastTurnInboxPolicy),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    _count: { messages: row.messageCount },
    preview: row.preparedPreview !== undefined
      ? row.preparedPreview
      : row.listPreview
        ? finalizePlainPreview(row.listPreview, row.listPreviewRole)
        : row.latestMessageExtract != null
          ? finalizePlainPreview(row.latestMessageExtract, row.latestMessageRole)
          : extractMessagePreview(
              boundSerializedMessageContent(row.latestMessageContent),
              row.latestMessageRole,
            ),
    summary: row.summary ?? null,
  };
  base.interruptedTurnStartedAt = getHostInterruptedTurnStartedAt(row.source, base, row.id);
  if (getHostAutoContinuePending(row.source, base, row.id)) base.autoContinuePending = true;
  const taskMove = readTaskMoveStateSafely(row.id);
  if (taskMove) base.taskMove = taskMove;
  if (row.source === 'plugin-page') return base;
  return { ...base, ...projectSessionRuntimeFields({ ...base, scheduledModelBaseline: row.scheduledModelBaseline, pendingModelChoice: row.pendingModelChoice }) };
}

function importedReplyText(content: unknown): unknown {
  if (!Array.isArray(content) || !content.length) return content;
  const texts: string[] = [];
  for (const block of content) {
    const record = block && typeof block === 'object' ? (block as { type?: unknown; text?: unknown }) : null;
    if (record?.type !== 'text' || typeof record.text !== 'string') return content;
    texts.push(record.text);
  }
  return texts.join('');
}

function parseRawAgentMeta(raw: string | null | undefined): AgentMeta | null {
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw) as AgentMeta;
  } catch {
    return null;
  }
}

function parseJsonOrText(rawContent: string): unknown {
  try {
    return JSON.parse(rawContent);
  } catch {
    return rawContent;
  }
}

export function parseStoredContent(role: string, rawContent: string): unknown {
  let content: unknown;
  try {
    content = JSON.parse(rawContent);
  } catch {
    return rawContent;
  }
  if (role === 'tool_result') {
    if (typeof content === 'object' && content !== null) return content;
    return typeof content === 'string' && rawContent === rawContent.trim() ? content : rawContent;
  }
  if (role === 'assistant') {
    if (typeof content === 'string') return rawContent === rawContent.trim() ? content : rawContent;
    if (isStructuredAssistantContentObject(content) || isStructuredContentBlockArray(content)) {
      return content;
    }
    return rawContent;
  }
  if (role === 'user') {
    if (typeof content === 'string') return rawContent === rawContent.trim() ? content : rawContent;
    if (
      isStructuredUserContentObject(content) ||
      isOrcaCommunicationObject(content) ||
      isStructuredContentBlockArray(content)
    ) {
      return content;
    }
    return rawContent;
  }
  return content;
}

export function projectContentForRecoveryOverwriteCheck(row: MessageRow): unknown {
  return projectStoredMessageContent(row.role, row.content, row.clientId, row.agentMeta, (_role, raw) => parseJsonOrText(raw));
}

export function projectStoredMessageContent(
  role: string,
  rawContent: string,
  clientId?: string | null,
  agentMeta?: AgentMeta | string | null,
  parse = parseStoredContent,
): unknown {
  let content = parse(role, rawContent);
  if (role === 'assistant' && clientId?.startsWith('cloud-history:')) {
    content = importedReplyText(content);
  }
  if (role === 'assistant' && typeof content === 'string') {
    content = stripInternalWebCitations(content);
  }
  const parsedMeta = typeof agentMeta === 'string' ? parseRawAgentMeta(agentMeta) : agentMeta ?? null;
  return role === 'agent_switch'
    ? projectHandoffPreview(content)
    : projectMcpAppHistory(content, parsedMeta?.mcpApp === true);
}

export function messageToCamel(row: MessageRow): Message {
  let agentMeta = parseRawAgentMeta(row.agentMeta);
  const rebuild = (agentMeta as (AgentMeta & { contextRebuild?: unknown }) | null)?.contextRebuild;
  if (rebuild) {
    const contextRebuild = projectHandoffPreview(rebuild);
    if (contextRebuild !== rebuild) agentMeta = { ...agentMeta, contextRebuild } as AgentMeta;
  }
  return {
    id: row.id,
    clientId: row.clientId,
    sessionId: row.sessionId,
    role: row.role as MessageRole,
    content: projectStoredMessageContent(row.role, row.content, row.clientId, agentMeta),
    toolUseId: row.toolUseId,
    agentMeta,
    agentKind: (row.agentKind as 'cc' | 'codex' | 'pi' | null) ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

export function normalizeRemoteHostId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function sessionCreateToRow(
  id: string,
  body:
    | {
        id?: string;
        title?: string;
        workingDir?: string;
        projectDir?: string | null;
        workspaceKind?: WorkspaceKind;
        model?: string;
        effort?: string;
        permissionMode?: string;
        fastMode?: boolean | 'ultrafast';
        planModeEnabled?: boolean;
        agentKind?: AgentKind | 'acp';
        orcaRole?: OrcaRole | null;
        parentSessionId?: string | null;
        forkedAtMessageId?: string | null;
        extraDirs?: string[];
        writableDirs?: string[];
        remoteHostId?: string | null;
        agentDeviceId?: string | null;
        orcaRemoteLead?: OrcaRemoteLead | null;
        createdBySession?: SessionCreatedBy | null;
        providerId?: string | null;
        source?: 'bot' | 'cindy-make' | 'cindy-make-merge';
      }
    | undefined,
  now: number,
): SessionInsert {
  return {
    id,
    title:
      typeof body?.title === 'string' && body.title.trim().length > 0
        ? body.title.trim()
        : DEFAULT_DRAFT_SESSION_TITLE,
    titleSource: 'default',
    workingDir: normalizeWorkingDirForStorage(body?.workingDir),
    projectDir: normalizeWorkingDirForStorage(body?.projectDir),
    workspaceKind: body?.workspaceKind ?? 'project',
    model: body?.model ?? 'claude-sonnet-4-6',
    effort: (body?.effort as SessionInsert['effort']) ?? 'high',
    permissionMode: (body?.permissionMode as SessionInsert['permissionMode']) ?? 'ask',
    status: 'active',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: (body?.fastMode ?? false),
    planModeEnabled: !!body?.planModeEnabled,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    agentKind: body?.agentKind ?? 'cc',
    orcaRole: body?.orcaRole ?? null,
    parentSessionId: body?.parentSessionId ?? null,
    forkedAtMessageId: body?.forkedAtMessageId ?? null,
    worktreePath: null,
    extraDirs: safeStringify(body?.extraDirs ?? []),
    writableDirs: safeStringify(body?.writableDirs ?? []),
    remoteHostId: normalizeRemoteHostId(body?.remoteHostId),
    agentDeviceId: normalizeRemoteHostId(body?.remoteHostId) ? null : normalizeRemoteHostId(body?.agentDeviceId),
    orcaRemoteLead: body?.orcaRemoteLead ? serializeOrcaRemoteLead(body.orcaRemoteLead) : null,
    createdBySession: body?.createdBySession ? serializeSessionCreatedBy(body.createdBySession) : null,
    providerId:
      typeof body?.providerId === 'string' && body.providerId.trim().length > 0
        ? body.providerId.trim()
        : null,
    source: body?.source ?? 'desktop',
    createdAt: now,
    updatedAt: now,
  };
}

export function sessionPatchToRow(
  patch: {
    title?: string;
    titleSource?: 'default' | 'auto' | 'user' | null;
    workingDir?: string;
    projectDir?: string | null;
    workspaceKind?: WorkspaceKind;
    model?: string;
    effort?: string | null;
    permissionMode?: string;
    providerId?: string | null;
    fastMode?: boolean | 'ultrafast';
    planModeEnabled?: boolean;
    sdkSessionId?: string | null;
    totalTokenUsage?: number;
    totalCostUsd?: number;
    contextTokens?: number;
    contextWindow?: number;
    clearedAt?: string | null;
    pinnedAt?: string | null;
    notificationsMuted?: boolean;
    snoozedUntil?: string | null;
    inboxHandled?: string | null | { reopen: string };
    status?: SessionStatus;
    orcaRole?: OrcaRole | null;
    extraDirs?: string[];
    writableDirs?: string[];
  },
  opts?: { bumpUpdatedAt?: boolean; allowEmptyEffort?: boolean; archivedAt?: number | null },
): Partial<SessionInsert> {
  const out: Partial<SessionInsert> = {};
  if (patch.title !== undefined) out.title = patch.title;
  if (patch.titleSource !== undefined) out.titleSource = patch.titleSource;
  if (patch.workingDir !== undefined)
    out.workingDir = normalizeWorkingDirForStorage(patch.workingDir);
  if (patch.workspaceKind !== undefined) out.workspaceKind = patch.workspaceKind;
  if (patch.projectDir !== undefined) {
    out.projectDir = normalizeWorkingDirForStorage(patch.projectDir);
  } else if (patch.workspaceKind === 'dialogue' || (patch.workspaceKind === 'project' && patch.workingDir !== undefined)) {
    out.projectDir = null;
  }
  if (patch.model !== undefined) out.model = patch.model;
  const persistableEffort = opts?.allowEmptyEffort && patch.effort === ''
    ? ('' as SessionInsert['effort'])
    : persistableSessionEffort(patch.effort);
  if (persistableEffort !== undefined) out.effort = persistableEffort;
  if (patch.permissionMode !== undefined)
    out.permissionMode = patch.permissionMode as SessionInsert['permissionMode'];
  if (patch.providerId !== undefined) out.providerId = patch.providerId;
  if (patch.fastMode !== undefined) out.fastMode = (patch.fastMode ?? false);
  if (patch.planModeEnabled !== undefined) out.planModeEnabled = !!patch.planModeEnabled;
  if (patch.sdkSessionId !== undefined) out.sdkSessionId = patch.sdkSessionId;
  if (patch.totalTokenUsage !== undefined) out.totalTokenUsage = patch.totalTokenUsage;
  if (patch.totalCostUsd !== undefined) out.totalCostUsd = patch.totalCostUsd;
  if (patch.contextTokens !== undefined) out.contextTokens = patch.contextTokens;
  if (patch.contextWindow !== undefined) out.contextWindow = patch.contextWindow;
  if (patch.clearedAt !== undefined) out.clearedAt = isoToMs(patch.clearedAt);
  if (patch.pinnedAt !== undefined) out.pinnedAt = isoToMs(patch.pinnedAt);
  if (patch.snoozedUntil !== undefined) {
    out.snoozedUntil = isoToMs(patch.snoozedUntil);
    out.snoozedAt = patch.snoozedUntil === null ? null : Date.now();
  }
  if (patch.notificationsMuted !== undefined) out.notificationsMuted = !!patch.notificationsMuted;
  if (patch.inboxHandled !== undefined) {
    const reopening = Boolean(patch.inboxHandled && typeof patch.inboxHandled === 'object');
    out.inboxHandledAt = reopening ? null : Date.now();
    if (reopening) out.lastTurnInboxPolicy = null;
  }
  if (patch.status !== undefined) {
    out.status = patch.status;
    out.snoozedUntil = null;
    out.snoozedAt = null;
    out.archivedAt = patch.status === 'archived'
      ? (opts?.archivedAt !== undefined ? opts.archivedAt : Date.now())
      : null;
    if (patch.status === 'active') out.lastTurnInboxPolicy = null;
  }
  if (patch.orcaRole !== undefined) out.orcaRole = patch.orcaRole;
  if (patch.extraDirs !== undefined) out.extraDirs = safeStringify(patch.extraDirs);
  if (patch.writableDirs !== undefined) out.writableDirs = safeStringify(patch.writableDirs);
  if (opts?.bumpUpdatedAt !== false) out.updatedAt = Date.now();
  return out;
}

export function serializePersistedAgentMeta(
  agentMeta: AgentMeta | Record<string, unknown> | null | undefined,
): string | null {
  if (agentMeta === undefined || agentMeta === null) return null;
  if (typeof agentMeta !== 'object' || Array.isArray(agentMeta)) {
    return safeStringify(agentMeta);
  }
  const source = agentMeta as Record<string, unknown>;
  if (source.botPrivateReply !== false && source.botTaskCoordination !== false) {
    const serialized = safeStringify(source);
    return serialized === '{}' ? null : serialized;
  }
  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if ((key === 'botPrivateReply' || key === 'botTaskCoordination') && value === false) {
      continue;
    }
    compact[key] = value;
  }
  const serialized = safeStringify(compact);
  return serialized === '{}' ? null : serialized;
}

export function messageCreateToRow(
  id: string,
  sessionId: string,
  body: {
    clientId: string;
    role: MessageRole;
    content: unknown;
    toolUseId?: string;
    agentMeta?: AgentMeta | null;
    agentKind?: 'cc' | 'codex' | 'pi' | 'acp' | null;
    createdAt?: number;
  },
  now: number,
): MessageInsert {
  return {
    id,
    clientId: body.clientId,
    sessionId,
    role: body.role as MessageInsert['role'],
    content: serializeMessageContent(body.role, body.content),
    toolUseId: body.toolUseId ?? null,
    agentMeta: serializePersistedAgentMeta(body.agentMeta),
    agentKind: body.agentKind ?? null,
    createdAt: body.createdAt ?? now,
  };
}

function msToIso(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined) return null;
  return new Date(ms).toISOString();
}

export function sessionUsageToCamel(row: SessionUsageRow): UsageHistorySession {
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    providerId: row.providerId,
    totalTokenUsage: row.totalTokenUsage,
    contextTokens: row.contextTokens,
    contextWindow: row.contextWindow,
    userSendAt: msToIso(row.userSendAt),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

function isoToMs(iso: string | null): number | null {
  if (iso === null || iso === undefined) return null;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : null;
}

export { isValidJsonString };

export function serializeMessageContent(role: string | undefined, value: unknown): string {
  if (typeof value !== 'string') return safeStringify(value);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return value;
  }
  if (role === 'assistant') {
    return JSON.stringify(value);
  }
  if (role === 'user') {
    if (isSerializedUserContentEnvelope(parsed)) return value;
    return JSON.stringify({ text: value });
  }
  return value;
}

export function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(String(value));
  }
}

export function safeParseStringArray(raw: string | null | undefined): string[] {
  if (raw == null || raw === '') return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
      return parsed;
    }
    return [];
  } catch {
    return [];
  }
}

function normalizeWorkspaceKind(raw: unknown): WorkspaceKind {
  return raw === 'dialogue' ? 'dialogue' : 'project';
}

function hasKey<T extends object>(obj: T, key: keyof T): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function parseResidentConfig(raw: string | null): ScheduleResidentConfig | null {
  if (!raw) return null;
  try {
    const normalized = normalizeScheduleResidentConfig(JSON.parse(raw));
    return normalized ?? null;
  } catch {
    return null;
  }
}

function parseScriptConfig(raw: string | null): ScriptExecutionConfig | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.command !== 'string' || !value.command.trim()) return undefined;
    const capabilities = Array.isArray(value.capabilities)
      ? value.capabilities.filter(
          (capability): capability is ScriptCapability => typeof capability === 'string',
        )
      : [];
    const timeoutMs =
      typeof value.timeoutMs === 'number' && Number.isFinite(value.timeoutMs) && value.timeoutMs > 0
        ? Math.floor(value.timeoutMs)
        : undefined;
    return { command: value.command, capabilities, ...(timeoutMs ? { timeoutMs } : {}) };
  } catch {
    return undefined;
  }
}

const PRE_RUN_HOOK_STATUSES = new Set(['passed', 'skipped', 'failed', 'timed_out', 'aborted']);
const PRE_RUN_HOOK_DECISIONS = new Set(['run', 'skip', 'block']);

function isPreRunPluginFailureAction(value: string | null): value is PreRunPluginFailureAction {
  return value === 'allow' || value === 'skip' || value === 'block';
}

function parsePreRunHookResult(raw: string | null): PreRunHookRunResult | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!PRE_RUN_HOOK_STATUSES.has(String(value.status))) return undefined;
    if (!PRE_RUN_HOOK_DECISIONS.has(String(value.decision))) return undefined;
    if (value.exitCode !== null && typeof value.exitCode !== 'number') return undefined;
    if (typeof value.durationMs !== 'number' || !Number.isFinite(value.durationMs))
      return undefined;
    if (typeof value.stdout !== 'string' || typeof value.stderr !== 'string') return undefined;
    if (
      typeof value.stdoutTruncated !== 'boolean' ||
      typeof value.stderrTruncated !== 'boolean' ||
      typeof value.timedOut !== 'boolean' ||
      typeof value.aborted !== 'boolean'
    ) {
      return undefined;
    }
    if (value.spawnError !== undefined && typeof value.spawnError !== 'string') return undefined;
    if (value.error !== undefined && typeof value.error !== 'string') return undefined;
    return value as unknown as PreRunHookRunResult;
  } catch {
    return undefined;
  }
}

function parseWebhookSource(value: unknown): Pick<ScheduleWebhookTrigger, 'source'> {
  if (value === undefined) return {};
  try {
    return { source: normalizeScheduleWebhookSource(value) };
  } catch {
    const preset = (value as { preset?: unknown } | null)?.preset;
    return typeof preset === 'string' && preset ? { source: value as ScheduleWebhookSource } : {};
  }
}

function parsePrTrigger(raw: string): Schedule['prTrigger'] {
  try {
    const value = JSON.parse(raw);
    return value === null ? null : normalizePrTrigger(value);
  } catch {
    return null;
  }
}

function parseGroupDelivery(raw: string | null): ScheduleGroupDelivery | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const groupId = typeof value.groupId === 'string' ? value.groupId.trim() : '';
    const sender = value.sender === 'assistant' || value.sender === 'bot' ? value.sender : null;
    if (!groupId || !sender) return undefined;
    const botId = sender === 'bot' && typeof value.botId === 'string' ? value.botId.trim() : undefined;
    if (sender === 'bot' && !botId) return undefined;
    const threadRootId = typeof value.threadRootId === 'string' && value.threadRootId.trim() ? value.threadRootId.trim() : undefined;
    const groupName = typeof value.groupName === 'string' && value.groupName.trim() ? value.groupName.trim().slice(0, 128) : undefined;
    return {
      groupId,
      ...(threadRootId ? { threadRootId } : {}),
      sender,
      ...(botId ? { botId } : {}),
      ...(groupName ? { groupName } : {}),
    };
  } catch {
    return undefined;
  }
}

function parseWebhookTrigger(raw: string | null): ScheduleWebhookTrigger | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.endpointId !== 'string' || !value.endpointId) return undefined;
    const events = Array.isArray(value.events)
      ? value.events.filter((event): event is string => typeof event === 'string')
      : [];
    const maxRuns = typeof value.maxRuns === 'number' && Number.isInteger(value.maxRuns) && value.maxRuns >= 1
      ? value.maxRuns
      : undefined;
    return {
      endpointId: value.endpointId,
      ...(events.length ? { events } : {}),
      ...parseWebhookSource(value.source),
      ...(maxRuns !== undefined ? { maxRuns } : {}),
    };
  } catch {
    return undefined;
  }
}

function serializeScriptConfig(config: ScriptExecutionConfig | undefined): string | null {
  return config ? JSON.stringify(config) : null;
}

export function scheduleToCamel(row: ScheduleRow): Schedule {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    jobType: row.jobType,
    jobConfig: row.jobConfig ?? undefined,
    executionMode: row.executionMode === 'script' ? 'script' : 'agent',
    scriptConfig: parseScriptConfig(row.scriptConfig),
    lifecycle: row.lifecycle === 'resident' ? 'resident' : 'oneshot',
    residentConfig: parseResidentConfig(row.residentConfig),
    ...(row.prTrigger ? { prTrigger: parsePrTrigger(row.prTrigger) } : {}),
    webhookTrigger: parseWebhookTrigger(row.webhookTrigger),
    source: row.source === 'project' ? 'project' : row.source === 'bot' ? 'bot' : 'user',
    projectConfigId: row.projectConfigId ?? undefined,
    kind: row.kind,
    cronExpr: row.cronExpr,
    timezone: row.timezone,
    recurring: !!row.recurring,
    manual: !!row.manual,
    intervalMs: row.intervalMs ?? undefined,
    agentKind: row.agentKind as SchedulerAgentKind,
    modelAgentKind: row.modelAgentKind ?? undefined,
    modelAgentDeviceId: row.modelAgentDeviceId ?? undefined,
    model: row.model ?? undefined,
    providerId: row.providerId ?? undefined,
    agentDeviceId: row.agentDeviceId ?? undefined,
    effort: row.effort ?? undefined,
    modelGroup: row.modelGroup ?? undefined,
    fastMode: (row.fastMode ?? false),
    workspaceKind: normalizeWorkspaceKind(row.workspaceKind),
    inheritedProjectDir: row.inheritedProjectDir ?? undefined,
    workingDir: row.workingDir ?? undefined,
    useWorktree: !!row.useWorktree,
    targetSessionId: row.targetSessionId ?? undefined,
    persistentSession: !!row.persistentSession,
    silentWhenIdle: !!row.silentWhenIdle,
    preRunHook: row.preRunHookCommand
      ? {
          command: row.preRunHookCommand,
          timeoutMs: row.preRunHookTimeoutMs ?? undefined,
        }
      : undefined,
    primaryHostKey: row.primaryHostKey ?? undefined,
    preRunPlugin: row.preRunPluginId
      ? {
          pluginId: row.preRunPluginId,
          onFailure: isPreRunPluginFailureAction(row.preRunPluginOnFailure) ? row.preRunPluginOnFailure : 'block',
        }
      : undefined,
    groupDelivery: parseGroupDelivery(row.groupDelivery),
    notify: {
      desktop: !!row.notifyDesktop,
      feishu: !!row.notifyFeishu,
      ...(row.notifyWecomGroup ? { wecomGroup: true } : {}),
    },
    status: row.status as ScheduleStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    scheduleRevision: row.scheduleRevision,
    lastFiredAt: row.lastFiredAt ?? undefined,
    lastFinishedAt: row.lastFinishedAt ?? undefined,
    nextFireAt: row.nextFireAt ?? undefined,
    expireAt: row.expireAt ?? undefined,
  };
}

export function scheduleCreateToRow(s: Schedule): ScheduleInsert {
  return {
    id: s.id,
    name: s.name,
    prompt: s.prompt,
    jobType: s.jobType ?? 'prompt',
    jobConfig: s.jobConfig ?? null,
    executionMode: s.executionMode ?? 'agent',
    scriptConfig: serializeScriptConfig(s.scriptConfig),
    lifecycle: s.lifecycle ?? 'oneshot',
    residentConfig: s.residentConfig ? JSON.stringify(s.residentConfig) : null,
    prTrigger: s.prTrigger === undefined ? null : JSON.stringify(s.prTrigger),
    webhookTrigger: s.webhookTrigger ? JSON.stringify(s.webhookTrigger) : null,
    source: s.source ?? 'user',
    projectConfigId: s.projectConfigId ?? null,
    kind: s.kind,
    cronExpr: s.cronExpr,
    timezone: s.timezone,
    recurring: s.recurring,
    manual: s.manual,
    intervalMs: s.intervalMs ?? null,
    agentKind: s.agentKind,
    modelAgentKind: s.modelAgentKind ?? null,
    modelAgentDeviceId: s.modelAgentDeviceId ?? null,
    model: s.model ?? null,
    providerId: s.providerId ?? null,
    agentDeviceId: s.agentDeviceId ?? null,
    effort: (s.effort as ScheduleInsert['effort']) ?? null,
    modelGroup: s.modelGroup ?? null,
    fastMode: (s.fastMode ?? false),
    workspaceKind: s.workspaceKind ?? 'project',
    inheritedProjectDir: s.inheritedProjectDir ?? null,
    workingDir: s.workingDir ?? null,
    useWorktree: s.useWorktree,
    targetSessionId: s.targetSessionId ?? null,
    persistentSession: !!s.persistentSession,
    silentWhenIdle: !!s.silentWhenIdle,
    preRunHookCommand: s.preRunHook?.command ?? null,
    preRunHookTimeoutMs: s.preRunHook?.timeoutMs ?? null,
    primaryHostKey: s.primaryHostKey ?? null,
    preRunPluginId: s.preRunPlugin?.pluginId ?? null,
    preRunPluginOnFailure: s.preRunPlugin?.onFailure ?? null,
    groupDelivery: s.groupDelivery ? JSON.stringify(s.groupDelivery) : null,
    notifyDesktop: s.notify.desktop,
    notifyFeishu: s.notify.feishu,
    notifyWecomGroup: s.notify.wecomGroup === true,
    status: s.status,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    lastFiredAt: s.lastFiredAt ?? null,
    lastFinishedAt: s.lastFinishedAt ?? null,
    nextFireAt: s.nextFireAt ?? null,
    expireAt: s.expireAt ?? null,
  };
}

export function schedulePatchToRow(patch: Partial<Schedule>): Partial<ScheduleInsert> {
  const out: Partial<ScheduleInsert> = {};
  if (hasKey(patch, 'name')) out.name = patch.name as string;
  if (hasKey(patch, 'prompt')) out.prompt = patch.prompt as string;
  if (hasKey(patch, 'jobType')) out.jobType = patch.jobType ?? 'prompt';
  if (hasKey(patch, 'jobConfig')) out.jobConfig = patch.jobConfig ?? null;
  if (hasKey(patch, 'executionMode')) out.executionMode = patch.executionMode ?? 'agent';
  if (hasKey(patch, 'scriptConfig')) out.scriptConfig = serializeScriptConfig(patch.scriptConfig);
  if (hasKey(patch, 'lifecycle')) out.lifecycle = patch.lifecycle ?? 'oneshot';
  if (hasKey(patch, 'residentConfig')) {
    out.residentConfig = patch.residentConfig ? JSON.stringify(patch.residentConfig) : null;
  }
  if (hasKey(patch, 'prTrigger')) out.prTrigger = patch.prTrigger === undefined ? null : JSON.stringify(patch.prTrigger);
  if (hasKey(patch, 'webhookTrigger')) out.webhookTrigger = patch.webhookTrigger ? JSON.stringify(patch.webhookTrigger) : null;
  if (hasKey(patch, 'source')) out.source = patch.source ?? 'user';
  if (hasKey(patch, 'projectConfigId')) out.projectConfigId = patch.projectConfigId ?? null;
  if (hasKey(patch, 'kind')) out.kind = patch.kind as ScheduleInsert['kind'];
  if (hasKey(patch, 'cronExpr')) out.cronExpr = patch.cronExpr as string;
  if (hasKey(patch, 'timezone')) out.timezone = patch.timezone as string;
  if (hasKey(patch, 'recurring')) out.recurring = patch.recurring as boolean;
  if (hasKey(patch, 'manual')) out.manual = patch.manual as boolean;
  if (hasKey(patch, 'intervalMs')) out.intervalMs = patch.intervalMs ?? null;
  if (hasKey(patch, 'agentKind')) out.agentKind = patch.agentKind as ScheduleInsert['agentKind'];
  if (hasKey(patch, 'modelAgentKind')) out.modelAgentKind = patch.modelAgentKind ?? null;
  if (hasKey(patch, 'modelAgentDeviceId')) out.modelAgentDeviceId = patch.modelAgentDeviceId ?? null;
  if (hasKey(patch, 'model')) out.model = patch.model ?? null;
  if (hasKey(patch, 'providerId')) out.providerId = patch.providerId ?? null;
  if (hasKey(patch, 'agentDeviceId')) out.agentDeviceId = patch.agentDeviceId ?? null;
  if (hasKey(patch, 'effort')) out.effort = (patch.effort as ScheduleInsert['effort']) ?? null;
  if (hasKey(patch, 'modelGroup')) out.modelGroup = patch.modelGroup ?? null;
  if (hasKey(patch, 'fastMode')) out.fastMode = (patch.fastMode ?? false);
  if (hasKey(patch, 'workspaceKind')) out.workspaceKind = patch.workspaceKind ?? 'project';
  if (hasKey(patch, 'inheritedProjectDir')) out.inheritedProjectDir = patch.inheritedProjectDir ?? null;
  if (hasKey(patch, 'workingDir')) out.workingDir = patch.workingDir ?? null;
  if (hasKey(patch, 'useWorktree')) out.useWorktree = patch.useWorktree as boolean;
  if (hasKey(patch, 'targetSessionId')) out.targetSessionId = patch.targetSessionId ?? null;
  if (hasKey(patch, 'persistentSession')) out.persistentSession = !!patch.persistentSession;
  if (hasKey(patch, 'silentWhenIdle')) out.silentWhenIdle = !!patch.silentWhenIdle;
  if (hasKey(patch, 'preRunHook')) {
    out.preRunHookCommand = patch.preRunHook?.command ?? null;
    out.preRunHookTimeoutMs = patch.preRunHook?.timeoutMs ?? null;
  }
  if (hasKey(patch, 'preRunPlugin')) {
    out.preRunPluginId = patch.preRunPlugin?.pluginId ?? null;
    out.preRunPluginOnFailure = patch.preRunPlugin?.onFailure ?? null;
  }
  if (hasKey(patch, 'groupDelivery')) {
    out.groupDelivery = patch.groupDelivery ? JSON.stringify(patch.groupDelivery) : null;
  }
  if (hasKey(patch, 'notify')) {
    const n = patch.notify;
    if (n == null) {
      out.notifyDesktop = false;
      out.notifyFeishu = false;
      out.notifyWecomGroup = false;
    } else {
      if (hasKey(n, 'desktop')) out.notifyDesktop = !!n.desktop;
      if (hasKey(n, 'feishu')) out.notifyFeishu = !!n.feishu;
      if (hasKey(n, 'wecomGroup')) out.notifyWecomGroup = !!n.wecomGroup;
    }
  }
  if (hasKey(patch, 'status')) out.status = patch.status as ScheduleStatus;
  if (hasKey(patch, 'createdAt')) out.createdAt = patch.createdAt as number;
  if (hasKey(patch, 'updatedAt')) out.updatedAt = patch.updatedAt as number;
  if (hasKey(patch, 'lastFiredAt')) out.lastFiredAt = patch.lastFiredAt ?? null;
  if (hasKey(patch, 'lastFinishedAt')) out.lastFinishedAt = patch.lastFinishedAt ?? null;
  if (hasKey(patch, 'nextFireAt')) out.nextFireAt = patch.nextFireAt ?? null;
  if (hasKey(patch, 'expireAt')) out.expireAt = patch.expireAt ?? null;
  return out;
}

export interface ProjectAutomationConsent {
  workingDir: string;
  consentedAt: number;
  configHash: string;
}

export function projectAutomationConsentToCamel(
  row: ProjectAutomationConsentRow,
): ProjectAutomationConsent {
  return {
    workingDir: row.workingDir,
    consentedAt: row.consentedAt,
    configHash: row.configHash,
  };
}

export function projectAutomationConsentToRow(
  consent: ProjectAutomationConsent,
): ProjectAutomationConsentInsert {
  return {
    workingDir: consent.workingDir,
    consentedAt: consent.consentedAt,
    configHash: consent.configHash,
  };
}

export function scheduleRunToCamel(row: ScheduleRunRow): ScheduleRun {
  const legacyCost = row.costUsd > 0 ? legacyUsdMoney(row.costUsd) : undefined;
  const currentCost =
    row.costCurrency && row.costAmount > 0
      ? normalizeRegionalMoney({
          amount: row.costAmount,
          currency: row.costCurrency,
          approximate: row.costIsApproximate,
          kind: 'actual-cost',
        })
      : undefined;
  const costMoney =
    legacyCost && currentCost
      ? legacyCost.currency === currentCost.currency
        ? addRegionalMoney([legacyCost, currentCost])
        : currentCost
      : (currentCost ?? legacyCost ?? zeroUsageMoney());
  const legacyEstimate =
    row.estimatedValueUsd > 0
      ? usdMoney(row.estimatedValueUsd, 'value-estimate', 'legacy-usd')
      : undefined;
  const currentEstimate =
    row.costCurrency && row.estimatedValueAmount > 0
      ? normalizeRegionalMoney({
          amount: row.estimatedValueAmount,
          currency: row.costCurrency,
          approximate: true,
          kind: 'value-estimate',
          estimateReasons: ['subscription-value'],
        })
      : undefined;
  const estimateAmounts = [
    ...(currentEstimate ? [currentEstimate] : []),
    ...(legacyEstimate ? [legacyEstimate] : []),
    ...(row.otherEstimatedValueAmount > 0 && row.costCurrency ? [{
      ...asValueEstimateMoney(legacyUsdMoney(row.otherEstimatedValueAmount)),
      currency: row.costCurrency === 'USD' ? 'CNY' as const : 'USD' as const,
    }] : []),
  ];
  const estimatedValueMoney = addCompatibleRegionalMoney(estimateAmounts, currentEstimate?.currency)
    ?? zeroUsageMoney('value-estimate');
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    sessionId: row.sessionId ?? undefined,
    firedAt: row.firedAt,
    finishedAt: row.finishedAt ?? undefined,
    status: row.status as RunStatus,
    errorMsg: row.errorMsg ?? undefined,
    costUsd: row.costUsd,
    estimatedValueUsd: row.estimatedValueUsd,
    costMoney,
    estimatedValueMoney,
    ...mixedEstimateAmounts(estimateAmounts),
    costAttribution: row.costAttribution,
    resultText: row.resultText ?? undefined,
    preRunHookResult: parsePreRunHookResult(row.preRunHookResult),
    triggerSource: row.triggerSource === 'webhook' || row.triggerSource === 'pr-status' || row.triggerSource === 'pr-check' ? row.triggerSource : undefined,
    readAt: row.readAt ?? undefined,
    heartbeatAt: row.heartbeatAt ?? undefined,
  };
}

export function scheduleRunCreateToRow(r: ScheduleRun): ScheduleRunInsert {
  return {
    id: r.id,
    scheduleId: r.scheduleId,
    sessionId: r.sessionId || null,
    firedAt: r.firedAt,
    finishedAt: r.finishedAt ?? null,
    status: r.status,
    errorMsg: r.errorMsg ?? null,
    costUsd: r.costUsd ?? 0,
    estimatedValueUsd: r.estimatedValueUsd ?? 0,
    costAmount: r.costMoney?.amount ?? 0,
    estimatedValueAmount: r.estimatedValueMoney?.amount ?? 0,
    costCurrency: r.costMoney?.currency ?? r.estimatedValueMoney?.currency ?? null,
    costIsApproximate: r.costMoney?.approximate ?? false,
    costAttribution: r.costAttribution ?? 'exact',
    resultText: r.resultText ?? null,
    preRunHookResult: r.preRunHookResult ? JSON.stringify(r.preRunHookResult) : null,
    triggerSource: r.triggerSource ?? null,
    mrObservation: r.mrObservation ?? null,
    readAt: r.readAt ?? null,
    heartbeatAt: r.heartbeatAt ?? null,
  };
}

export function scheduleRunPatchToRow(patch: Partial<ScheduleRun>): Partial<ScheduleRunInsert> {
  const out: Partial<ScheduleRunInsert> = {};
  if (hasKey(patch, 'scheduleId')) out.scheduleId = patch.scheduleId as string;
  if (hasKey(patch, 'sessionId')) out.sessionId = patch.sessionId || null;
  if (hasKey(patch, 'firedAt')) out.firedAt = patch.firedAt as number;
  if (hasKey(patch, 'finishedAt')) out.finishedAt = patch.finishedAt ?? null;
  if (hasKey(patch, 'status')) out.status = patch.status as ScheduleRunInsert['status'];
  if (hasKey(patch, 'errorMsg')) out.errorMsg = patch.errorMsg ?? null;
  if (hasKey(patch, 'costUsd')) out.costUsd = patch.costUsd ?? 0;
  if (hasKey(patch, 'estimatedValueUsd')) {
    out.estimatedValueUsd = patch.estimatedValueUsd ?? 0;
  }
  if (hasKey(patch, 'costMoney')) {
    out.costAmount = patch.costMoney?.amount ?? 0;
    out.costCurrency = patch.costMoney?.currency ?? null;
    out.costIsApproximate = patch.costMoney?.approximate ?? false;
  }
  if (hasKey(patch, 'estimatedValueMoney')) {
    out.estimatedValueAmount = patch.estimatedValueMoney?.amount ?? 0;
    out.costCurrency = patch.estimatedValueMoney?.currency ?? out.costCurrency ?? null;
  }
  if (hasKey(patch, 'costAttribution')) {
    out.costAttribution = patch.costAttribution ?? 'legacy';
  }
  if (hasKey(patch, 'resultText')) out.resultText = patch.resultText ?? null;
  if (hasKey(patch, 'preRunHookResult')) {
    out.preRunHookResult = patch.preRunHookResult ? JSON.stringify(patch.preRunHookResult) : null;
  }
  if (hasKey(patch, 'readAt')) out.readAt = patch.readAt ?? null;
  if (hasKey(patch, 'heartbeatAt')) out.heartbeatAt = patch.heartbeatAt ?? null;
  return out;
}
