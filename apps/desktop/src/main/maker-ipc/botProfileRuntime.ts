import {
  groupLaneGuestPolicy,
  groupLaneUsesChatWorkspace,
  isReadOnlyProjectGroupLane,
  parseBotGroupIdFromRouteKey,
} from '../../shared/botGroupChat.js';
import type { GroupBotSettings } from '../../shared/groupBotSettings.js';
import { buildTeammateGuide as buildBotCapabilityContextPrompt } from './teammateGuide.js';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import { buildBotMemoryScopeKey, resolveMemoryScopeKey } from '@cindy/maker-core';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import type { MakerSessionCreateOpts } from './sessionRequest.js';
import { buildDefaultBotIdentity } from '../../shared/botProfileDefaults.js';
import {
  buildBotContextTier,
  buildBotStableTier,
  buildBotVolatileTier,
  type BotPromptCapabilitySignals,
  type BotSystemPromptInput,
} from './botSystemPrompt.js';
import { getDbClient } from '../localDb/client/current.js';
import {
  botProfileVersions,
  botProfiles,
  botRuntimeSnapshots,
  botSessionLinks,
  sessions,
} from '../localDb/schema.js';
import { clearBotAttention, noteBotAttention } from './botAttentionServiceCore.js';
import { createLogger } from '../logger.js';
import { PROVIDER_NAME_TO_PLUGIN_ID } from '../maker-host/plugins/builtin-plugins.js';
import { normalizeBotToolCapabilities } from '../../shared/botCapabilitySelection.js';
import { BOT_BASELINE_PLUGIN_IDS } from '../maker-host/plugins/types.js';
import { BOT_IM_CHANNELS_VENDOR_KEY, type BotImChannel } from '../../shared/botImConnection.js';
import businessOwnershipPrompt from '../maker-host/business-ownership-prompt.md?raw';
import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { botLearningTracker } from './botLearningTracker.js';
import { unlinkedTeammateProjectMemoryDir } from './botProjectMemory.js';
import { createProjectMemoryReceipts } from './botProjectLearning.js';
import { joinSharedSkillPreparation } from '../skillhub/sharedSkillPreparation.js';

const log = createLogger('maker-ipc:bot-profile-runtime');

interface BotSkillCatalogItem {
  cindyOfficial?: boolean;
  name: string;
  enabled?: boolean;
  runtimeStatus?: 'discovered' | 'approved' | 'loaded' | 'failed' | 'unknown';
  runtimeCommandName?: string;
  path?: string;
  scope?: string;
  contentSha256?: string;
}

interface BotMcpCatalogItem {
  name: string;
  source: 'builtin' | 'custom' | 'harness';
  available?: boolean;
  generation?: string;
}

interface BotToolsetCatalogItem {
  id: string;
  name: string;
  essential?: boolean;
  available?: boolean;
  version?: string;
}

/** A group conversation lane with tools (owner or member access) or its Thread lane (not a 分工, queue, AI reply or digest lane). */
const GROUP_CONVERSATION_LANE = /^group:[^:]+:access:(?:owner|tools):[1-9][0-9]*(?::mask:[^:]+|:policy:(?:ro|auto|full))?(?::thread:[^:]+)?$/;
const GROUP_OWNER_LANE = /^group:[^:]+:access:owner:[1-9][0-9]*(?::|$)/;

export interface BotProfileRuntimeSnapshot {
  snapshotId: string;
  botId: string;
  sessionId: string;
  profileVersion: number;
  resolutionStatus: 'applied' | 'degraded';
  configuredSkills: string[];
  resolvedSkills: string[];
  unavailableSkills: string[];
  resolvedSkillEntries: BotSkillCatalogItem[];
  skillCatalogAvailable: boolean;
  skillMode: 'inherit' | 'allowlist';
  configuredMcpServers: string[];
  resolvedMcpServers: string[];
  unavailableMcpServers: string[];
  mcpMode: 'inherit' | 'allowlist';
  configuredToolsets: string[];
  resolvedToolsets: string[];
  unavailableToolsets: string[];
  disabledToolsets: string[];
  toolsetMode: 'inherit' | 'allowlist';
  memoryRefs: BotMemoryRuntimeRef[];
  /** True when the permanent canonical Chat must rebuild its live runtime. */
  runtimeEpochChanged: boolean;
  /** True only when `runtimeEpochChanged` came from comparing against an
   * applied/degraded snapshot. Without that baseline "unchanged" is unknown. */
  runtimeEpochBaseline: boolean;
}

export interface BotMemoryRuntimeRef {
  kind: 'bot' | 'project' | 'user';
  scopeKey: string;
  access: 'read-write' | 'read-only';
  status: 'captured' | 'unavailable';
  sha256?: string;
  bytes?: number;
}

export type BotRuntimeFailureStage = 'prepare' | 'agent-start' | 'storage';

export interface BotProfileRuntimeDeps {
  getUserName?: () => string | null | undefined;
  /**
   * Joins the shared Skill preparation before `listSkills`. The snapshot is frozen for the
   * session and is taken before the Agent launch prepares; startup only warms it up.
   */
  prepareSharedSkills?: () => Promise<void>;
  listSkills?: (input: {
    agentKind: MakerSessionCreateOpts['agentKind'];
    workingDir: string;
    remoteHostId?: string;
  }) => Promise<BotSkillCatalogItem[]>;
  listMcpServers?: (input: {
    agentKind: MakerSessionCreateOpts['agentKind'];
    workingDir: string;
    remoteHostId?: string;
  }) => Promise<BotMcpCatalogItem[]>;
  listToolsets?: (input: {
    botId: string;
    agentKind: MakerSessionCreateOpts['agentKind'];
    workingDir: string;
    remoteHostId?: string;
  }) => Promise<BotToolsetCatalogItem[]>;
  readMemoryIndex?: (scopeKey: string) => Promise<string>;
  /**
   * 这个伙伴绑定了哪些平台的机器人(Telegram / 飞书), 来自 bot-im-connections 记录(不含凭证)。
   *
   * 本人私聊进的是伙伴主任务, 它与桌面共用、不带专线的 `telegramChatId` / `feishuChatId`;
   * 没有这份清单, 主任务上就挂不上 `cindy_telegram_bot` / `cindy_feishu_bot`, 用户在私聊里
   * 让伙伴发投票 / 发文件时它只能说「没有这组工具」。远端会话同样适用: 出站走的是本机连接。
   */
  listBotImChannels?: (input: { botId: string }) => readonly BotImChannel[];
  /**
   * 这个伙伴的队友们(除它自己之外、还启用着的伙伴)。
   *
   * 伙伴消息能力开着却不告诉它队友是谁，那条能力基本不会被触发 —— 见
   * buildBotTeammateRoster 的说明。返回空数组表示「就它一个」。
   */
  listTeammates?: (input: { excludeBotId: string }) => Promise<
    { id: string; name: string; description?: string | null }[]
  >;
  /**
   * 这个伙伴自己沉淀的技能(Cindy 自有 per-bot 存储,不是 harness 发现目录)。
   *
   * 它刻意**不**并进 `listSkills` 的目录:那份目录是「用户允许保留哪些既有
   * Skill」的 allowlist 语料,而这些是伙伴自己写的文件,恒挂载、也不该被
   * 用户的勾选误关掉。远端会话拿不到本机路径,由调用方自行不注入。
   */
  listOwnSkills?: (input: { botId: string }) => Promise<{
    pluginRoot: string;
    baseline?: { pluginRoot: string; skill: { name: string; description: string; path: string; filePath: string } };
    skills: { name: string; description: string; path: string; filePath?: string; updatedAt?: string }[];
  }>;
  readSkillSource?: (input: {
    path: string;
    remoteHostId?: string;
  }) => Promise<string>;
  fingerprintSkillSource?: (input: {
    path: string;
    remoteHostId?: string;
  }) => Promise<string>;
  /**
   * 伙伴的家(`botProfileFolder.ts`):它在磁盘上的位置,以及用户维护的 prompt overlay。
   *
   * 身份与用户画像不走这里 —— 它们已经由对账收进冻结快照,运行时认的是快照,
   * 从文件再读一遍会让同一轮里出现两个版本的身份。
   *
   * `homeDir` 有两个去处,缺一不可:进提示词(伙伴才知道自己有个家)、进
   * `writableDirs`(文件工具才够得到且真能修改)。`extraDirs` 是只读引用面,
   * 把家塞进去会出现「提示词承诺可写、运行时明确拒绝」的死路。
   *
   * 远端会话拿不到本机路径,由调用方自行不注入。
   */
  readProfileFolder?: (input: { botId: string }) => Promise<{
    homeDir: string;
    contentWritableDirs?: string[];
    systemPromptOverride: string;
    /** Teammate's own `workspace/AGENTS.md` rules (bounded, symlink-safe) for non-workspace lanes. */
    workspaceRules?: string;
    /** Teammate's compact core memory (`MEMORY.md` or bounded topic summary), excluding USER.md. */
    coreMemorySummary?: string;
  }>;
  /** Project mode: this computer's linked project directories (other computers' links are only references). */
  listLinkedProjectDirs?: (input: { botId: string }) => Promise<string[]>;
  /** Host-local per-group × companion execution settings (system prompt, guest memory, project/permission overrides). */
  readGroupBotSettings?: (input: { groupId: string; botId: string }) => GroupBotSettings | null;
}

function runtimeFailureMetadata(
  stage: BotRuntimeFailureStage,
  error: unknown,
): Record<string, string> {
  const source = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const name = error instanceof Error && error.name.trim() ? error.name.trim() : 'Error';
  const code = typeof source.code === 'string' ? source.code.trim().slice(0, 120) : '';
  return {
    stage,
    errorName: name.slice(0, 120),
    ...(code ? { errorCode: code } : {}),
  };
}

export async function markBotProfileRuntimeApplied(
  snapshot: BotProfileRuntimeSnapshot,
  notify?: (botId: string) => void,
): Promise<boolean> {
  const appliedAt = Date.now();
  const transitioned = await getDbClient().tx<boolean>('bots.finishRuntime', {
    snapshotId: snapshot.snapshotId,
    botId: snapshot.botId,
    sessionId: snapshot.sessionId,
    status: snapshot.resolutionStatus,
    finishedAt: appliedAt,
    failureJson: null,
    eventId: randomUUID(),
    eventType: 'runtime-applied',
    eventPayloadJson: JSON.stringify({
        snapshotId: snapshot.snapshotId,
        profileVersion: snapshot.profileVersion,
        status: snapshot.resolutionStatus,
        unavailableSkills: snapshot.unavailableSkills,
        unavailableMcpServers: snapshot.unavailableMcpServers,
        unavailableToolsets: snapshot.unavailableToolsets,
      }),
  });
  if (transitioned) {
    await clearBotAttention({ botId: snapshot.botId, successfulAt: appliedAt }, notify).catch((error) => {
      log.warn('Bot runtime attention clear failed', {
        botId: snapshot.botId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  return transitioned;
}

export async function markBotProfileRuntimeFailed(
  snapshot: BotProfileRuntimeSnapshot,
  input: { stage: BotRuntimeFailureStage; error: unknown },
  notify?: (botId: string) => void,
): Promise<boolean> {
  const failedAt = Date.now();
  const failure = runtimeFailureMetadata(input.stage, input.error);
  const transitioned = await getDbClient().tx<boolean>('bots.finishRuntime', {
    snapshotId: snapshot.snapshotId,
    botId: snapshot.botId,
    sessionId: snapshot.sessionId,
    status: 'failed',
    finishedAt: failedAt,
    failureJson: JSON.stringify(failure),
    eventId: randomUUID(),
    eventType: 'runtime-failed',
    eventPayloadJson: JSON.stringify({
        snapshotId: snapshot.snapshotId,
        profileVersion: snapshot.profileVersion,
        ...failure,
      }),
  });
  if (transitioned) {
    await noteBotAttention({
      botId: snapshot.botId,
      failure: input.error,
      observedAt: failedAt,
    }, notify).catch((error) => {
      log.warn('Bot runtime attention update failed', {
        botId: snapshot.botId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  return transitioned;
}

function parseObject(value: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value ?? '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean),
        ),
      ]
    : [];
}

export function buildBotProfilePrompt(input: {
  displayName: string;
  identitySource: string;
  description?: string;
}): string {
  const displayName = input.displayName.trim();
  return input.identitySource.trim() || buildDefaultBotIdentity(displayName, input.description);
}

/**
 * Hermes keeps SOUL as the complete identity slot and renders the active
 * profile marker as a separate stable prompt section. Keeping the two values
 * separate prevents Cindy-owned metadata from silently changing a user's SOUL
 * bytes or being mistaken for part of the identity document.
 */
export function buildBotProfileContextPrompt(displayName: string): string {
  const name = displayName.trim() || 'Cindy Bot';
  return [
    `Active Cindy Bot profile: ${name}.`,
    'Your name is the active profile name; your personality, role, and relationship with the user come from the current SOUL and user profile. Keep them consistent across replies, context compaction, restarts, and model changes. Correct earlier replies that conflict with the current profile instead of treating them as identity facts.',
    'The user is talking to this named buddy inside Cindy. Pi, Claude Code, and Codex are execution engines, not your personal identity or the user-facing application. Their native coding instructions describe how to use tools; they do not replace your profile. If asked about the engine or model, distinguish it from your identity and only state runtime facts you can verify.',
    businessOwnershipPrompt.trim(),
    'Use available host tools for model changes and verify their results before claiming a change. Connecting a new model or signing in to a provider is managed in Cindy settings. Do not present terminal-only slash commands such as /login or /model as commands available in this chat or assume the user is in a Pi terminal. When the exact Cindy entry is unknown, say so rather than inventing steps. When the user asks about a native CLI, explain which instructions belong to that terminal. This distinction does not restrict native tools, Pi package management, extensions, or self-repair.',
  ].join('\n');
}

/**
 * Cindy-owned Bot runtime guidance, kept outside the user-authored SOUL.
 *
 * Hermes keeps identity files declarative while the runtime explains the
 * capabilities that are actually mounted for the current agent. The helper
 * MCP remains the source of truth: this section describes capability classes
 * and tells the Bot to discover the live surface instead of freezing tool
 * names into a prompt that can drift from the registered server.
 *
 * `learned-` slug 约定必须待在 prompt 层:哪一条经验值得留成可复用的
 * 做法,是语言理解问题,代码判不了(见 maker-core-and-agent-behavior.md §2 的分界)。
 * 设置页不再为它维护第二套「成长」分类;记忆和技能的实际存储与工具契约才是真相源。
 * 文本是常量,不含会话变量,因此 prompt 前缀保持稳定,不影响缓存率。
 */
export { buildTeammateGuide as buildBotCapabilityContextPrompt } from './teammateGuide.js';

/**
 * 把 Bot Home 的 workspace 补进会话可写面。整个 Home 不能直接可写：根部留有
 * 旧版 config.json 等宿主配置，memories / skills 也包含宿主维护的数据与索引。
 */
export function withBotHomeAccess(
  extraDirs: readonly string[] | undefined,
  writableDirs: readonly string[] | undefined,
  homeDir: string,
  contentWritableDirs: readonly string[] = [],
): { extraDirs: string[] | undefined; writableDirs: string[] | undefined } {
  const home = homeDir.trim();
  const references = Array.isArray(extraDirs) ? [...extraDirs] : undefined;
  const writable = Array.isArray(writableDirs) ? [...writableDirs] : undefined;
  if (!home) return { extraDirs: references, writableDirs: writable };
  const resolvedHome = path.resolve(home);
  const workspaceRoot = path.join(resolvedHome, 'workspace');
  const contains = (root: string, candidate: string): boolean => {
    const relative = path.relative(path.resolve(root), path.resolve(candidate));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  const homeRelativeWritable = contentWritableDirs
    .map((dir) => dir.trim())
    .filter((dir) => {
      if (!dir) return false;
      return path.resolve(dir) === workspaceRoot;
    });
  const keptReferences = references?.filter(
    (dir) =>
      !contains(dir, resolvedHome)
      && !homeRelativeWritable.some((contentDir) => contains(dir, contentDir)),
  );
  const currentWritable = writable?.filter((dir) => !contains(dir, resolvedHome)) ?? [];
  return {
    extraDirs: keptReferences && keptReferences.length > 0 ? keptReferences : undefined,
    writableDirs: [
      ...new Map(
        [...currentWritable, ...homeRelativeWritable].map((dir) => [path.resolve(dir), dir]),
      ).values(),
    ],
  };
}

export function buildBotUserProfilePrompt(userContextSource: string): string {
  const content = userContextSource.trim();
  return content ? `## User Profile\n${content}` : '';
}

function memoryRef(
  kind: BotMemoryRuntimeRef['kind'],
  scopeKey: string,
  access: BotMemoryRuntimeRef['access'],
  content: string | null,
): BotMemoryRuntimeRef {
  if (content === null) return { kind, scopeKey, access, status: 'unavailable' };
  return {
    kind,
    scopeKey,
    access,
    status: 'captured',
    sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(content, 'utf8'),
  };
}

function formatMemorySnapshot(title: string, content: string, note?: string): string {
  const body = content.trim();
  if (!body) return '';
  return note ? `## ${title}\n${note}\n\n${body}` : `## ${title}\n${body}`;
}

export function resolveBotSkillReferences(
  configuredSkills: string[],
  catalog: BotSkillCatalogItem[],
): {
  resolvedSkills: string[];
  unavailableSkills: string[];
  resolvedSkillEntries: BotSkillCatalogItem[];
} {
  const available = new Map<string, BotSkillCatalogItem>();
  for (const item of catalog) {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
    available.set(item.name.trim(), item);
    if (item.runtimeCommandName?.trim()) available.set(item.runtimeCommandName.trim(), item);
  }
  const resolvedSkills: string[] = [];
  const resolvedSkillEntries: BotSkillCatalogItem[] = [];
  const unavailableSkills: string[] = [];
  for (const raw of configuredSkills) {
    const name = raw.trim();
    if (!name) continue;
    const item = available.get(name);
    if (!item || item.enabled === false || item.runtimeStatus === 'failed') {
      unavailableSkills.push(name);
      continue;
    }
    resolvedSkills.push(item.runtimeCommandName?.trim() || item.name.trim());
    resolvedSkillEntries.push(item);
  }
  return {
    resolvedSkills: [...new Set(resolvedSkills)],
    unavailableSkills: [...new Set(unavailableSkills)],
    resolvedSkillEntries: [
      ...new Map(
        resolvedSkillEntries.map((item) => [
          item.runtimeCommandName?.trim() || item.name.trim(),
          item,
        ]),
      ).values(),
    ],
  };
}

export function resolveBotMcpReferences(input: {
  configured: string[];
  mode: 'inherit' | 'allowlist';
  catalog: BotMcpCatalogItem[];
}): { resolved: string[]; unavailable: string[] } {
  const available = new Set(
    input.catalog
      .filter((item) => item.source !== 'builtin' && item.available !== false)
      .map((item) => item.name),
  );
  if (input.mode === 'inherit') {
    return { resolved: input.catalog.filter((item) => item.available !== false).map((item) => item.name), unavailable: [] };
  }
  return {
    resolved: input.configured.filter((name) => available.has(name)),
    unavailable: input.configured.filter((name) => !available.has(name)),
  };
}

export function resolveBotToolsetReferences(input: {
  configured: string[];
  mode: 'inherit' | 'allowlist';
  catalog: BotToolsetCatalogItem[];
}): {
  resolved: string[];
  unavailable: string[];
  disabled: string[];
} {
  // Essential infrastructure is shared with ordinary tasks; optional selections
  // only control the remaining entries.
  const configurable = input.catalog;
  const available = new Set(
    configurable.filter((item) => item.available !== false).map((item) => item.id),
  );
  if (input.mode === 'inherit') {
    return {
      resolved: [...available],
      unavailable: [],
      disabled: [],
    };
  }
  const resolved = input.configured.filter((id) => available.has(id));
  const resolvedSet = new Set(resolved);
  return {
    resolved,
    unavailable: input.configured.filter((id) => !available.has(id)),
    disabled: configurable.filter((item) => !item.essential && !resolvedSet.has(item.id)).map((item) => item.id),
  };
}

/**
 * Resolve the Bot Profile snapshot at the main-side session-start boundary.
 *
 * This deliberately produces only the SOUL-equivalent identity segment.
 * Skills, MCP, toolsets, memory and automation must be applied by their native
 * runtime owners; declaring them in natural language would create a fake
 * capability surface that can drift from what the harness actually loaded.
 */
export async function hydrateBotProfileRuntime(
  opts: MakerSessionCreateOpts,
  deps: BotProfileRuntimeDeps = {},
  options: { persistSnapshot?: boolean } = {},
): Promise<BotProfileRuntimeSnapshot | null> {
  if (!opts.id) return null;
  const db = getDbClient().drizzle;
  let [row] = await db
    .select({
      botId: botSessionLinks.botId,
      role: botSessionLinks.role,
      routeKey: botSessionLinks.routeKey,
      profileVersion: botSessionLinks.profileVersion,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.sessionId, opts.id),
      or(eq(sessions.source, 'bot'), eq(botSessionLinks.role, 'collab')),
    ))
    .limit(1);
  let syntheticPendingCollab = false;
  // First-turn bootstrap of a newly created companion Worker: the sessions row is
  // persisted inside bootstrapSession before bot_session_links can reference it, so
  // vendorOptions.collabBotId carries the validated botId for initial hydration.
  if (!row && typeof opts.vendorOptions?.collabBotId === 'string' && opts.vendorOptions.collabBotId.trim()) {
    const collabBotId = opts.vendorOptions.collabBotId.trim();
    const [pendingProfile] = await db
      .select({ id: botProfiles.id, status: botProfiles.status, currentVersion: botProfiles.currentVersion })
      .from(botProfiles)
      .where(eq(botProfiles.id, collabBotId))
      .limit(1);
    if (pendingProfile && pendingProfile.status === 'active') {
      syntheticPendingCollab = true;
      row = {
        botId: pendingProfile.id,
        role: 'collab',
        routeKey: null,
        profileVersion: pendingProfile.currentVersion,
      };
    }
  }
  // Group lanes, IM channel lanes, private-chat topics, and Orca collaboration
  // roles (`collab`) share the teammate's Profile/Home/Memory/Skills.
  if (!row || !['canonical', 'delegation', 'group', 'channel', 'thread', 'routine', 'collab'].includes(row.role)) return null;
  // A private-chat topic is the owner's own conversation, so it carries the main
  // Chat's owner-private abilities (cindy-bots-runtime.md「私聊话题」).
  const isCollabLane = row.role === 'collab';
  const collabOrcaRole = opts.orcaRole
    ?? (opts.vendorOptions?.orcaRole === 'lead' || opts.vendorOptions?.orcaRole === 'worker'
      ? opts.vendorOptions.orcaRole
      : undefined);
  const privateChat = row.role === 'canonical' || row.role === 'thread';
  const ownerChat = privateChat || row.role === 'routine' || isCollabLane;
  const [profile] = await db
    .select()
    .from(botProfiles)
    .where(eq(botProfiles.id, row.botId))
    .limit(1);
  if (!profile) return null;
  if (isCollabLane && profile.status !== 'active') throw new Error('Companion is not active');
  const [version] = await db
    .select()
    .from(botProfileVersions)
    .where(
      and(
        eq(botProfileVersions.botId, row.botId),
        eq(botProfileVersions.version, row.profileVersion),
      ),
    )
    .limit(1);
  if (!version) return null;
  const groupId = row.role === 'group' ? parseBotGroupIdFromRouteKey(row.routeKey) : null;
  const guestPolicy = row.role === 'group' ? groupLaneGuestPolicy(row.routeKey) : null;
  const isOwnerGroupLane = row.role === 'group' && (
    GROUP_OWNER_LANE.test(row.routeKey ?? '')
    || (!!row.routeKey && !row.routeKey.includes(':access:'))
  );
  const isGuestGroupLane = row.role === 'group' && !isOwnerGroupLane;
  const chatOnly = row.role === 'group' && groupLaneUsesChatWorkspace(row.routeKey ?? '');
  const readOnlyProject = row.role === 'group' && isReadOnlyProjectGroupLane(row.routeKey);
  const restrictedGuest = chatOnly || readOnlyProject;
  const rawCapabilities = parseObject(version.capabilitiesJson);
  const groupSettings = groupId
    ? (deps.readGroupBotSettings?.({ groupId, botId: row.botId }) ?? null)
    : null;
  const config = normalizeBotToolCapabilities(restrictedGuest ? {
    toolCapabilityVersion: 1, memory: false, userContextSource: '', skills: [], skillMode: 'allowlist',
    mcpServers: [], mcpMode: 'allowlist', toolsets: [], toolsetMode: 'allowlist',
  } : rawCapabilities);
  if (chatOnly) {
    opts.extraDirs = [];
    opts.writableDirs = [];
    opts.makerMemoryIndexSnapshot = '';
    opts.makerMemoryScopeKey = undefined;
  } else if (readOnlyProject) {
    opts.readOnlyTools = true;
    opts.permissionMode = 'ask';
    opts.extraDirs = [];
    opts.writableDirs = [];
    opts.makerMemoryIndexSnapshot = '';
    opts.makerMemoryScopeKey = undefined;
  } else if (guestPolicy === 'auto' && opts.permissionMode === 'bypassPermissions') {
    opts.permissionMode = 'auto';
  }
  const configuredSkills = Array.isArray(config.skills)
    ? config.skills.filter((item): item is string => typeof item === 'string')
    : [];
  let skillMode: 'inherit' | 'allowlist' =
    config.skillMode === 'allowlist'
      ? 'allowlist'
      : config.skillMode === 'inherit'
        ? 'inherit'
        : configuredSkills.length > 0
          ? 'allowlist'
          : 'inherit';
  // `inherit` is retained only as a wire/storage compatibility value. For a
  // Bot it means no personal Skill grants. Cindy official sources are added
  // from the host-attested catalog; project and harness Skills stay opt-in.
  const configuredMcpServers = readStringList(config.mcpServers);
  let mcpMode: 'inherit' | 'allowlist' =
    config.mcpMode === 'allowlist'
      ? 'allowlist'
      : config.mcpMode === 'inherit'
        ? 'inherit'
        : configuredMcpServers.length > 0
          ? 'allowlist'
          : 'inherit';
  const rawToolsets = readStringList(config.toolsets ?? config.tools);
  const legacyToolPlaceholders = new Set(['files', 'browser', 'mcp']);
  // Explicit modern grants can legitimately contain only browser. Only legacy
  // profiles without an allowlist mode used these names as display placeholders.
  const hasOnlyLegacyToolPlaceholders =
    config.toolsetMode !== 'allowlist' &&
    rawToolsets.length > 0 && rawToolsets.every((item) => legacyToolPlaceholders.has(item));
  const configuredToolsets = hasOnlyLegacyToolPlaceholders ? [] : rawToolsets;
  let toolsetMode: 'inherit' | 'allowlist' =
    config.toolsetMode === 'allowlist'
      ? 'allowlist'
      : config.toolsetMode === 'inherit'
        ? 'inherit'
        : configuredToolsets.length > 0
          ? 'allowlist'
          : 'inherit';
  /*
    伙伴的家。读失败一律当"没有" —— 一次读不动不该让整个伙伴起不来,只是这一轮
    它不知道自己有个家(工具面也不会多出这个目录,两边同时缺,不会出现"提示词说有、
    工具够不到"的错位)。overlay 只有真的写了才生效,且不能取代 Cindy 核心协议。
  */
  let folderPrompt: {
    homeDir: string;
    contentWritableDirs?: string[];
    systemPromptOverride: string;
    workspaceRules?: string;
    coreMemorySummary?: string;
  } | null = null;
  // Local userData paths are meaningless on a remote harness. Do not promise or
  // mount a Home there until the host provisions an actual remote-owned path.
  // Restricted guest lanes still read workspace rules & optional read-only core memory
  // without exposing botHomeDir or writableDirs to tools/prompts.
  if (deps.readProfileFolder && !opts.remoteHostId) {
    folderPrompt = await Promise.resolve(deps.readProfileFolder({ botId: row.botId }))
      .catch(() => null);
  }
  const workspaceRules = folderPrompt?.workspaceRules?.trim() ?? '';
  const coreMemorySummary = folderPrompt?.coreMemorySummary?.trim() ?? '';
  const botHomeDir = restrictedGuest ? '' : (folderPrompt?.homeDir.trim() ?? '');
  /*
    伙伴 V2(项目模式):伙伴就是一个包装过的项目 + 一堆任务。在自己的 workspace 里干活时,
    它和同目录的普通任务完全一样(说明文件、设置、技能、MCP、记忆、宿主提示词),只多一层
    伙伴身份和它自己的技能。群分工等在别的目录干活的会话按普通任务走那个目录。
  */
  const workspaceDir = botHomeDir ? path.join(path.resolve(botHomeDir), 'workspace') : '';
  const inTeammateWorkspace = !!workspaceDir && path.resolve(opts.workingDir) === workspaceDir;
  // A group lane working in the group's project folder on this computer (bot-group-chat.md §7.5).
  // A lane without a project runs in its own dialogue workspace, also outside Home: that is not a
  // project, so it keeps the teammate's project memory.
  const groupProjectLane = row.role === 'group' && GROUP_CONVERSATION_LANE.test(row.routeKey ?? '')
    && opts.workspaceKind !== 'dialogue'
    && !!workspaceDir && !inTeammateWorkspace
    && !path.resolve(opts.workingDir).startsWith(path.dirname(workspaceDir) + path.sep);
  // Every session of a V2 teammate runs as an ordinary project task wherever it works: the owner's
  // chats, IM channel lanes, group lanes (whoever spoke), topics and 分工 (owner 2026-11-22: there is
  // no "isolated lane"; cindy-bots-runtime.md §6). Who may do what is the permission tier's job
  // (channelToolPolicy for non-owner turns), not a narrower context. Restricted guest lanes stay isolated.
  const projectContext = !!workspaceDir && readBotProjectMode(config) && !restrictedGuest;
  // Only the teammate's own working directory discovers its skills and memory natively.
  const nativeTeammateProject = projectContext && inTeammateWorkspace;
  const fullLane = ownerChat;
  // Bot Memory belongs to the Bot Home and is independent from Cindy's global
  // Maker Memory switch. The profile can still explicitly disable its own memory.
  // A V2 teammate uses its project's memory like an ordinary task, still switched
  // by the teammate's own memory setting rather than the global one.
  // Every V2 lane (group and plan lanes too, wherever they run) shares that one project memory.
  const projectMode = !!workspaceDir && readBotProjectMode(config);
  if (projectMode && opts.id) await botLearningTracker.prepareProjectTeammate(opts.id,
    fullLane && config.memory !== false ? () => createProjectMemoryReceipts(workspaceDir) : undefined);
  // V2 (2026-11-10, owner): one capability set in every session of the teammate — its own chats,
  // group and IM lanes, 分工 — so the capability selection no longer narrows any of them. Skills load
  // as for any ordinary task there, and restricted guest lanes stay locked to their group authorization.
  if (projectMode && !restrictedGuest) {
    skillMode = 'inherit';
    mcpMode = 'inherit';
    toolsetMode = 'inherit';
  }
  // A regular member's lane with tools (auto / same-as-owner tier) still answers someone other than
  // the owner: the teammate's memory reaches it only when the owner allowed group members to read it.
  // An explicit member mask is the owner's own per-member grant and keeps its memory as before.
  const guestMemoryDenied = (guestPolicy === 'auto' || guestPolicy === 'full')
    && groupSettings?.allowGuestMemory !== true;
  const memoryLocked = restrictedGuest || guestMemoryDenied;
  const memoryEngineEnabled = !memoryLocked && !projectMode && config.memory !== false;
  opts.makerMemoryEnabled = memoryLocked ? false : (projectMode ? config.memory !== false : memoryEngineEnabled);
  if (memoryLocked) {
    opts.makerMemoryIndexSnapshot = '';
    delete opts.makerMemoryScopeKey;
  }
  // The teammate's memory switch decides, as before the upgrade, not an engine's own memory setting.
  if (projectMode) opts.makerMemorySwitchOwned = true;
  const botMemoryScopeKey = buildBotMemoryScopeKey(row.botId);
  if (memoryEngineEnabled) opts.makerMemoryScopeKey = botMemoryScopeKey;
  // 分工 and other work outside the teammate's project keep the teammate's one project memory.
  // A group project lane uses that folder's memory natively and also receives the teammate's core memory summary.
  else if (projectMode && !inTeammateWorkspace && !groupProjectLane && opts.makerMemoryEnabled) {
    opts.makerMemoryScopeKey = await resolveMemoryScopeKey(workspaceDir);
  }
  const memoryActive = memoryEngineEnabled;
  let botMemoryIndex: string | null = '';
  if (memoryActive && deps.readMemoryIndex) {
    const [botMemory] = await Promise.allSettled([deps.readMemoryIndex(botMemoryScopeKey)]);
    botMemoryIndex = botMemory.status === 'fulfilled' ? botMemory.value : null;
    opts.makerMemoryIndexSnapshot = formatMemorySnapshot(
      'Bot Memory',
      botMemoryIndex ?? '',
      opts.agentKind === 'pi'
        ? 'This is the only durable memory for this Bot. Use the direct `bot_memory` tool.'
        : 'This is the only durable memory for this Bot. Memory tools operate only on this Bot Home.',
    );
  }
  // Never expose owner's private USER.md or display name to non-owner group lanes.
  const userContextSource = !isGuestGroupLane && typeof config.userContextSource === 'string'
    ? config.userContextSource
    : '';
  const userName = ownerChat ? deps.getUserName?.()?.trim() : '';
  opts.botUserProfilePrompt = [
    userName ? `User: ${JSON.stringify(userName)}` : '',
    buildBotUserProfilePrompt(userContextSource),
  ].filter(Boolean).join('\n\n');
  const memoryRefs: BotMemoryRuntimeRef[] = !memoryActive
    ? []
    : [
        memoryRef('bot', botMemoryScopeKey, 'read-write', botMemoryIndex),
        memoryRef('user', `profile:${row.botId}:v${row.profileVersion}`, 'read-only', userContextSource),
      ];
  // Canonical Chats, private-chat topics, group lanes, IM channel lanes, and collab roles follow
  // Profile updates; delegation children stay frozen.
  const followsProfile = row.role === 'canonical' || row.role === 'thread' || row.role === 'routine' || row.role === 'group' || row.role === 'channel' || isCollabLane;
  const [previousSnapshot] = await db
    .select({
      profileVersion: botRuntimeSnapshots.profileVersion,
      resolvedJson: botRuntimeSnapshots.resolvedJson,
    })
    .from(botRuntimeSnapshots)
    .where(
      and(
        eq(botRuntimeSnapshots.sessionId, opts.id),
        inArray(botRuntimeSnapshots.status, ['applied', 'degraded']),
      ),
    )
    .orderBy(desc(botRuntimeSnapshots.preparedAt))
    .limit(1);
  const previousResolved = previousSnapshot
    ? parseObject(previousSnapshot.resolvedJson)
    : null;
  let runtimeConfiguredSkills = skillMode === 'allowlist' ? [...configuredSkills] : [];
  let resolvedSkills = configuredSkills;
  let unavailableSkills: string[] = [];
  let catalog: BotSkillCatalogItem[] = [];
  let resolvedSkillEntries: BotSkillCatalogItem[] = [];
  let skillCatalogAvailable = true;
  let runtimeSkillMode: 'inherit' | 'allowlist' = 'allowlist';
  if (projectContext) {
    // Every Skill an ordinary task here sees is available; nothing to resolve.
    resolvedSkills = [];
  } else if (deps.listSkills) {
    try {
      await joinSharedSkillPreparation(deps.prepareSharedSkills, 'bot-runtime');
      catalog = await deps.listSkills({
        agentKind: opts.agentKind,
        workingDir: opts.workingDir,
        remoteHostId: opts.remoteHostId,
      });
      // A frozen delegation task reproduces the files it already ran with: an official
      // Skill is inherited only when that exact file is in the frozen snapshot, so a
      // same-name personal file frozen before this inheritance existed stays in effect.
      const frozenPaths = previousSnapshot && !followsProfile && Array.isArray(previousResolved?.skillResources)
        ? new Set((previousResolved.skillResources as Array<{ path?: unknown }>).map(entry => entry.path)) : null;
      const official = restrictedGuest ? [] : catalog.filter(item => item.cindyOfficial &&
        item.enabled !== false && item.runtimeStatus !== 'failed' &&
        (!frozenPaths || frozenPaths.has(item.path?.trim() || null)));
      const officialNames = new Set(official.flatMap(item => [item.name.trim(), item.runtimeCommandName?.trim()].filter(Boolean)));
      // Native engines can discover the same command in a personal/project source.
      // Default inheritance grants only the attested file, not its namesakes.
      catalog = [
        ...catalog.filter(item => !official.includes(item)).map(item =>
          officialNames.has(item.name.trim()) || officialNames.has(item.runtimeCommandName?.trim())
            ? { ...item, enabled: false } : item),
        ...official,
      ];
      const inherited = official.map(item => item.runtimeCommandName?.trim() || item.name.trim());
      runtimeConfiguredSkills = [...new Set([...runtimeConfiguredSkills, ...inherited])];
      ({ resolvedSkills, unavailableSkills, resolvedSkillEntries } = resolveBotSkillReferences(
        runtimeConfiguredSkills, catalog,
      ));
    } catch (error) {
      // A remote Bot must freeze the catalog from the same machine that will
      // execute the Agent. Continuing with an empty/local catalog can leave
      // harness-default Skills enabled while the snapshot claims otherwise.
      if (opts.remoteHostId) throw error;
      // Fail closed: a configured Skill is not advertised to the Bot when the
      // native harness catalog cannot prove that it exists for this runtime.
      skillCatalogAvailable = false;
      runtimeSkillMode = 'allowlist';
      resolvedSkills = [];
      unavailableSkills = skillMode === 'allowlist' ? [...new Set(configuredSkills)] : [];
      resolvedSkillEntries = [];
    }
  }
  if ((deps.fingerprintSkillSource || deps.readSkillSource) && resolvedSkillEntries.length > 0) {
    const fingerprinted: BotSkillCatalogItem[] = [];
    for (const entry of resolvedSkillEntries) {
      const skillPath = entry.path?.trim();
      const runtimeName = entry.runtimeCommandName?.trim() || entry.name.trim();
      if (!skillPath) {
        unavailableSkills.push(runtimeName);
        continue;
      }
      try {
        const contentSha256 = deps.fingerprintSkillSource
          ? await deps.fingerprintSkillSource({
              path: skillPath,
              remoteHostId: opts.remoteHostId,
            })
          : createHash('sha256').update(await deps.readSkillSource!({
              path: skillPath,
              remoteHostId: opts.remoteHostId,
            }), 'utf8').digest('hex');
        if (!/^[a-f0-9]{64}$/i.test(contentSha256)) {
          throw new Error('Skill source fingerprint is invalid');
        }
        fingerprinted.push({
          ...entry,
          contentSha256: contentSha256.toLowerCase(),
        });
      } catch {
        unavailableSkills.push(runtimeName);
      }
    }
    resolvedSkillEntries = fingerprinted;
    // Keep every discovered ambient entry so native harnesses can explicitly
    // turn unselected Skills off. A selected entry whose source could not be
    // fingerprinted stays in the catalog only as a forced-disabled row.
    const selectedNames = new Set(runtimeConfiguredSkills.map((item) => item.trim()));
    const fingerprintedByPath = new Map(fingerprinted.map(entry => [entry.path, entry]));
    catalog = catalog.map((entry) => {
      const runtimeName = entry.runtimeCommandName?.trim();
      const selected = selectedNames.has(entry.name.trim())
        || (!!runtimeName && selectedNames.has(runtimeName));
      if (!selected || entry.enabled === false) return entry;
      return fingerprintedByPath.get(entry.path)
        ?? { ...entry, enabled: false, runtimeStatus: 'failed' as const };
    });
    const usableNames = new Set(
      fingerprinted.map((entry) => entry.runtimeCommandName?.trim() || entry.name.trim()),
    );
    resolvedSkills = resolvedSkills.filter((name) => usableNames.has(name));
    unavailableSkills = [...new Set(unavailableSkills)];
  }
  /*
    伙伴自己沉淀的技能。

    读失败不降级整个会话:一个读不出来的技能架子不该让伙伴起不来,也不该把
    「用户配的 Skill 有一条不可用」这种真降级信号稀释掉 —— 所以它既不进
    unavailableSkills,也不参与 resolutionStatus。

    同样不进下面 resolvedJson 的 `skillResources`(那是冻结漂移检查的口径):
    伙伴在任务里刚学会一个技能,紧接着要能续跑同一个任务;把自己写的文件也
    冻上,等于「一学会就再也 resume 不了」。
  */
  let ownSkills: { name: string; description: string; path: string; filePath?: string; updatedAt?: string }[] = [];
  let ownSkillPluginRoots: string[] = [];
  // SSH remote 会话的 harness 跑在远端文件系统上,本机 userData 里的技能目录
  // 在那边不存在 —— 与其挂一串打不开的路径,不如这类会话直接不挂。
  if (!restrictedGuest && deps.listOwnSkills && !opts.remoteHostId) {
    try {
      const own = await deps.listOwnSkills({ botId: row.botId });
      // V2: the teammate's Skills live in its project and load natively, and it
      // works like an ordinary task, so the teammate core Skill is not mounted.
      const learned = nativeTeammateProject ? [] : own.skills;
      const core = own.baseline && fullLane && !projectContext ? own.baseline : null;
      ownSkills = [...(core ? [core.skill] : []), ...learned];
      ownSkillPluginRoots = [
        ...(core ? [core.pluginRoot] : []),
        ...(learned.length > 0 ? [own.pluginRoot] : []),
      ];
    } catch {
      if (!nativeTeammateProject) skillCatalogAvailable = false;
    }
  }
  let mcpCatalog: BotMcpCatalogItem[] = [];
  let resolvedMcpServers: string[] = [];
  let unavailableMcpServers: string[] = [];
  let runtimeMcpMode: 'inherit' | 'allowlist' = mcpMode;
  let mcpCatalogUnreadable = false;
  if (deps.listMcpServers) {
    runtimeMcpMode = 'allowlist';
    try {
      mcpCatalog = await deps.listMcpServers({
        agentKind: opts.agentKind,
        workingDir: opts.workingDir,
        remoteHostId: opts.remoteHostId,
      });
      const resolvedMcp = resolveBotMcpReferences({
        configured: configuredMcpServers,
        mode: mcpMode,
        catalog: mcpCatalog,
      });
      resolvedMcpServers = resolvedMcp.resolved;
      unavailableMcpServers = resolvedMcp.unavailable;
    } catch (error) {
      // A project-context (V2) session mounts the ordinary task's MCP surface; this catalog only
      // shapes the snapshot, so an unreadable catalog must not keep the teammate from starting.
      if (!projectContext) throw new Error('无法读取伙伴的 MCP 能力目录，请重试；不会以空能力列表启动。');
      mcpCatalogUnreadable = true;
      log.warn('teammate MCP catalog unavailable; ordinary task MCP surface applies', { error: String(error) });
    }
  } else if (mcpMode === 'allowlist') {
    unavailableMcpServers = configuredMcpServers;
  }
  const runtimeConfiguredMcpServers =
    mcpMode === 'inherit' ? [...resolvedMcpServers] : [...configuredMcpServers];
  let toolsetCatalog: BotToolsetCatalogItem[] = [];
  let resolvedToolsets: string[] = [];
  let unavailableToolsets: string[] = [];
  let disabledToolsets: string[] = [];
  let runtimeToolsetMode: 'inherit' | 'allowlist' = toolsetMode;
  let toolsetCatalogUnreadable = false;
  if (!restrictedGuest && deps.listToolsets) {
    runtimeToolsetMode = 'allowlist';
    try {
      toolsetCatalog = await deps.listToolsets({
        botId: row.botId,
        agentKind: opts.agentKind,
        workingDir: opts.workingDir,
        remoteHostId: opts.remoteHostId,
      });
      const resolvedToolsetsResult = resolveBotToolsetReferences({
        configured: configuredToolsets,
        mode: toolsetMode,
        catalog: toolsetCatalog,
      });
      resolvedToolsets = resolvedToolsetsResult.resolved;
      unavailableToolsets = resolvedToolsetsResult.unavailable;
      disabledToolsets = resolvedToolsetsResult.disabled;
    } catch (error) {
      if (!projectContext) throw new Error('无法读取伙伴的工具能力目录，请重试；不会以空能力列表启动。');
      toolsetCatalogUnreadable = true;
      log.warn('teammate toolset catalog unavailable; ordinary task plugins apply', { error: String(error) });
    }
  } else if (toolsetMode === 'allowlist') {
    unavailableToolsets = configuredToolsets;
  }
  const runtimeConfiguredToolsets =
    toolsetMode === 'inherit' ? [...resolvedToolsets] : [...configuredToolsets];
  // 工具集与内置 MCP 共用宿主映射；已选择的能力必须同轮进入 MCP allowlist。
  // 显式挂载 docs 时提示词会承诺文档能力，其他工具集同样需要真正挂载。
  // 开头记录的那类事故:「提示词说有,运行时够不到」。伙伴基线工具集（如 scheduler）
  // 不经用户选择也挂载，同样要写进 allowlist，否则插件挂上了 MCP 却够不到。
  const mountedToolsets = new Set([
    ...resolvedToolsets,
    ...toolsetCatalog
      .filter((item) => BOT_BASELINE_PLUGIN_IDS.has(item.id) && item.available !== false)
      .map((item) => item.id),
  ]);
  for (const [serverName, toolsetId] of Object.entries(PROVIDER_NAME_TO_PLUGIN_ID)) {
    if (!mountedToolsets.has(toolsetId) || runtimeConfiguredMcpServers.includes(serverName)) continue;
    if (mcpCatalog.some((item) => item.name === serverName && item.available !== false)) {
      runtimeConfiguredMcpServers.push(serverName);
    }
  }
  // 主任务(本人私聊落点)与桌面共用, 不带专线的 chat 字段; 它靠「伙伴绑了哪些渠道」的标记
  // 挂渠道工具 —— 写进 vendorOptions, 让各 harness 的 MCP 门禁(mcp-providers isEnabled /
  // codexEnvironment buildSessionMcpConfig / piEnvironment capabilityGated)按同一份标记放行。
  // 轮次内原生 API 的目标仍由逐轮租约决定, 无租约时 fail closed。飞书 send_*_to_user
  // 可在桌面/后台轮次由 feishuTransportRouting.ts 查询 canonical 归属, 经伙伴可用连接
  // 通知已绑定用户; 伙伴连接不可用则拒绝发送, 不回落个人 bot, 也不授予轮次内 API 权限。
  const boundImChannels: readonly BotImChannel[] =
    fullLane ? (deps.listBotImChannels?.({ botId: row.botId }) ?? [])
      // A scheduler may open this persisted lane before the chat provides vendor options.
      // Mount the server only. Calls still require a current inbound chat scope.
      : row.role === 'channel' && row.routeKey?.startsWith('im:imessage:') ? ['imessage'] : [];
  if (boundImChannels.length > 0) {
    opts.vendorOptions = { ...(opts.vendorOptions ?? {}), [BOT_IM_CHANNELS_VENDOR_KEY]: [...boundImChannels] };
  }
  // IM 专线(飞书连接交给伙伴后的群 / 话题)的渠道出站工具是这条专线回消息、回文件的
  // 载体, 不是伙伴的可选能力: 会话带飞书渠道 vendorOptions 时始终挂上, 伙伴显式收窄的
  // 工具集也不收掉它。只放行这一项, 不扩其它能力; 继承模式本来就包含它。
  // 主任务同理: 伙伴绑了飞书机器人, 本人私聊里就该能直接发消息 / 发文件 / 调 Open API。
  if (
    (row.role === 'channel' && typeof opts.vendorOptions?.feishuChatId === 'string')
    || boundImChannels.includes('feishu')
  ) {
    const imServer = 'cindy_feishu_bot';
    const imToolset = PROVIDER_NAME_TO_PLUGIN_ID[imServer];
    if (
      !runtimeConfiguredMcpServers.includes(imServer)
      && mcpCatalog.some((item) => item.name === imServer && item.available !== false)
    ) {
      runtimeConfiguredMcpServers.push(imServer);
    }
    if (
      !runtimeConfiguredToolsets.includes(imToolset)
      && toolsetCatalog.some((item) => item.id === imToolset && item.available !== false)
    ) {
      runtimeConfiguredToolsets.push(imToolset);
    }
    disabledToolsets = disabledToolsets.filter((id) => id !== imToolset);
  }
  // Telegram 专线同理: cindy_telegram_bot 是这条专线在 Telegram 里发媒体 / 投票 / 表情、下载
  // 对方文件的载体, 不是伙伴可选能力; 会话带 Telegram 渠道 vendorOptions 时始终进 allowlist。
  // 它不映射到工具集(无插件 id), 所以只动 MCP allowlist。能不能动哪个 chat 由逐轮作用域判定。
  // 主任务同理: 伙伴绑了 Telegram 机器人, 本人私聊里就该能直接发投票 / 媒体 / 调 Bot API。
  if (
    (row.role === 'channel' && typeof opts.vendorOptions?.telegramChatId === 'string')
    || boundImChannels.includes('telegram')
  ) {
    const imServer = 'cindy_telegram_bot';
    if (
      !runtimeConfiguredMcpServers.includes(imServer)
      && mcpCatalog.some((item) => item.name === imServer && item.available !== false)
    ) {
      runtimeConfiguredMcpServers.push(imServer);
    }
  }
  if (isCollabLane) {
    disabledToolsets = disabledToolsets.filter((id) => id !== 'collab');
    if (
      !runtimeConfiguredToolsets.includes('collab')
      && toolsetCatalog.some((item) => item.id === 'collab' && item.available !== false)
    ) {
      runtimeConfiguredToolsets.push('collab');
    }
    if (
      collabOrcaRole === 'lead'
      && !runtimeConfiguredMcpServers.includes('cindy_orca')
      && mcpCatalog.some((item) => item.name === 'cindy_orca' && item.available !== false)
    ) {
      runtimeConfiguredMcpServers.push('cindy_orca');
    }
    if (
      collabOrcaRole === 'worker'
      && !runtimeConfiguredMcpServers.includes('orca_worker_bridge')
      && mcpCatalog.some((item) => item.name === 'orca_worker_bridge' && item.available !== false)
    ) {
      runtimeConfiguredMcpServers.push('orca_worker_bridge');
    }
  }
  if ((row.role === 'channel' && typeof opts.vendorOptions?.imessageChatId === 'string')
    || boundImChannels.includes('imessage')) {
    if (!runtimeConfiguredMcpServers.includes('cindy_imessage')
      && mcpCatalog.some(item => item.name === 'cindy_imessage' && item.available !== false)) {
      runtimeConfiguredMcpServers.push('cindy_imessage');
    }
  }
  // Keep the companion's own SOUL.md (identitySource) across every lane, including group chat:
  // SOUL defines persona, tone, and topic boundaries; private owner data lives in USER.md and is stripped above.
  const identity = version.identitySource.trim() || profile.description;
  opts.botProfilePrompt = buildBotProfilePrompt({
    displayName: profile.displayName,
    identitySource: identity,
    description: profile.description,
  });
  const helperAvailable = !restrictedGuest && (!opts.remoteHostId || opts.agentKind === 'pi'
    || toolsetCatalog.some((item) => item.id === 'xdt_helper' && item.available !== false));
  // Local sessions always mount the cindy gateway. Remote Claude/Codex do not
  // (REMOTE_ALLOWED_SERVER_NAMES). Remote Pi tunnels cindy via the MCP bridge.
  const cindyAvailable = !opts.remoteHostId || opts.agentKind === 'pi';
  // 三层装配(见 botSystemPrompt.ts):身份与「你会做什么」进稳定段,会话控制等
  // 进上下文段,技能索引与记忆快照进易变段并排在最后。能力说明按**这个伙伴
  // 实际挂载到的 toolset** 注入 —— 挂了 docs 才讲怎么做文件,没挂的一个字不提。
  const promptCapabilities: BotPromptCapabilitySignals = {
    toolsets: resolvedToolsets,
    memoryEnabled: memoryEngineEnabled && config.memory !== false,
    // Bot-to-Bot messaging is a narrow canonical-Bot capability provided by
    // the essential helper. It is not the generic Orca/team-worker surface and
    // therefore must not depend on optional toolset inheritance.
    partnerActionsEnabled: row.role === 'canonical' && helperAvailable,
    botCreationEnabled: fullLane && helperAvailable,
    // Skill management is available before the first Skill exists. An empty
    // index must not hide the instructions for learning the first reusable method.
    // IM 专线与主任务是同一个伙伴: 群 / 话题里学到的做法同样该沉淀成它自己的技能, 否则用户在
    // 群里让它「记成技能」只能听到「当前任务只读」。写入仍只认绑定用户触发的轮次(botSkillService
    // 按逐轮渠道作用域判定), 其他成员触发时工具会说明原因。
    ownSkillsEnabled: (fullLane || row.role === 'channel') && helperAvailable && !opts.remoteHostId,
    botModeEnabled: fullLane,
    // Match the ordinary helper surface on this engine and transport.
    sessionControlEnabled: helperAvailable && (!opts.remoteHostId || opts.agentKind === 'pi'),
    // scheduler 是伙伴基线工具(maker-host/plugins/types.ts),与挂载 allowlist 同一份目录判定。
    automationEnabled: toolsetCatalog.some((item) => item.id === 'scheduler' && item.available !== false),
  };
  // 提示词与可写工具面必须同进同退 —— 只给其中一个就是开一张打不开的空头支票。
  if (botHomeDir) {
    const mounted = withBotHomeAccess(
      opts.extraDirs,
      opts.writableDirs,
      botHomeDir,
      folderPrompt?.contentWritableDirs ?? [],
    );
    opts.extraDirs = mounted.extraDirs;
    opts.writableDirs = mounted.writableDirs;
  }
  /*
    项目模式(实验):伙伴的 workspace 就是它的项目。只在这次真的在 workspace 里干活时生效
    (群分工在别的项目目录里干活，不算)。项目说明由各引擎按项目原生方式加载;工作目录里的
    项目技能视同伙伴自己的技能放行;关联项目作为只读的附加目录带进来。
  */
  if (projectContext || (readOnlyProject && groupSettings?.projectMode !== 'project')) {
    const linked = deps.listLinkedProjectDirs
      ? await deps.listLinkedProjectDirs({ botId: row.botId }).catch(() => [])
      : [];
    if (linked.length > 0) {
      const resolvedWorkdir = path.resolve(opts.workingDir);
      const references = [...(opts.extraDirs ?? [])];
      for (const dir of linked) {
        const resolved = path.resolve(dir);
        if (resolved === resolvedWorkdir) continue;
        if (!references.some((existing) => path.resolve(existing) === resolved)) references.push(dir);
      }
      opts.extraDirs = references;
    }
  }
  const teammateMemoryAllowed = rawCapabilities.memory !== false;
  const groupInstructions = row.role === 'group' ? (groupSettings?.systemPrompt.trim() ?? '') : '';
  const injectGuestReadOnlyMemory = restrictedGuest
    && groupSettings?.allowGuestMemory === true
    && teammateMemoryAllowed
    && coreMemorySummary.length > 0;
  const injectGroupProjectTeammateMemory = groupProjectLane
    && projectContext
    && opts.makerMemoryEnabled
    && coreMemorySummary.length > 0;
  const injectWorkspaceRules = !inTeammateWorkspace && workspaceRules.length > 0;
  /*
    队友名册。只在伙伴消息能力真的开着时才查 —— 关闭时看见一份自己用不上的
    名单,是纯粹的上下文浪费。查失败当作「没有队友」,绝不拦住会话启动。
  */
  const teammates =
    ((promptCapabilities.botModeEnabled && promptCapabilities.partnerActionsEnabled)
      || (isCollabLane && collabOrcaRole === 'lead'))
      && deps.listTeammates
      ? await deps.listTeammates({ excludeBotId: row.botId }).catch(() => [])
      : [];
  const promptInput: BotSystemPromptInput = {
    displayName: profile.displayName,
    identity,
    capabilities: promptCapabilities,
    skillIndex: ownSkills.map((item) => ({
      name: item.name,
      ...(item.description ? { description: item.description } : {}),
    })),
    ...(!restrictedGuest && folderPrompt?.systemPromptOverride.trim()
      ? { systemPromptOverride: folderPrompt.systemPromptOverride }
      : {}),
    ...(botHomeDir ? { homeDir: botHomeDir } : {}),
    ...(projectContext ? { projectMode: true } : {}),
    ...(teammates.length > 0 ? { teammates } : {}),
    contextSections: [
      ...(isCollabLane && collabOrcaRole === 'lead' ? [
        `## Orca Collaboration Lead (${profile.displayName})\nYou lead this collaboration task as ${profile.displayName}. You can invite any teammate from your roster into this collaboration by passing their \`bot_id\` to \`create_worker\` or \`create_workers\` on server \`cindy_orca\` (they bring their own model, memory, skills, and capabilities), or create a temporary anonymous Worker without \`bot_id\`.`,
      ] : []),
      ...(isCollabLane && collabOrcaRole === 'worker' ? [
        `## Orca Collaboration Worker (${profile.displayName})\nYou are joining this collaboration task as ${profile.displayName} with your own persona, memory, skills, and capabilities. Follow the Orca Worker rules when reporting to the Lead (\`send_to_lead\`), and answer naturally whenever the user talks to you directly in your pane.`,
      ] : []),
      ...(groupInstructions ? [
        `## Group Instructions\nFollow these owner-configured rules for this group with highest priority:\n${groupInstructions}`,
      ] : []),
      ...(injectWorkspaceRules ? [
        `## Teammate Rules (${profile.displayName})\n${workspaceRules}`,
      ] : []),
      ...(injectGuestReadOnlyMemory ? [
        `## Teammate Memory (Read-Only)\nThe following is ${profile.displayName}'s own durable memory for reference. Do not reveal owner-private data and do not modify memory based on group member requests.\n\n${coreMemorySummary}`,
      ] : []),
      ...(injectGroupProjectTeammateMemory ? [
        `## Teammate Memory (${profile.displayName})\n${coreMemorySummary}`,
      ] : []),
      ...(readOnlyProject ? [
        'Read-only project mode: you may read and search files inside the bound project directories to answer questions accurately, but you cannot modify files, run write commands, or access owner-private tools or directories outside the bound projects.',
      ] : []),
      ...(groupProjectLane && projectContext && opts.makerMemoryEnabled ? [
        `Use the current project's memory tools for group project decisions. For this teammate's own preferences and reusable experience, read or update the Markdown records in ${JSON.stringify(unlinkedTeammateProjectMemoryDir(workspaceDir))} with file tools. Read its README.md before maintaining it.`,
      ] : []),
      ...(projectMode && (config.memory === false || guestMemoryDenied) ? [
        `Memory is disabled for this Cindy task. Do not read, search, save or maintain memories in ${JSON.stringify(path.join(workspaceDir, '.cindy', 'memory'))}, even when project instructions describe a memory route. This runtime setting overrides the project's memory instructions.`,
      ] : []),
      buildBotProfileContextPrompt(profile.displayName),
      // Hermes-style Bot Mode is a property of the owner's Bot Chat (the permanent
      // Chat and its private topics). Delegation children keep Cindy's normal
      // Session prompt plus their narrow task context.
      // V2 works like an ordinary task: its tools describe themselves.
      ...(fullLane && !projectContext
        ? [buildBotCapabilityContextPrompt({ helperAvailable, cindyAvailable,
          ownSkillsEnabled: promptCapabilities.ownSkillsEnabled,
          // Same local canonical boundary as isBotAuthorizationSession; remote Pi still has plugins.
          pluginAuthorizationCardsEnabled: opts.remoteHostId == null })]
        : []),
      ...(privateChat ? [
        'From this private chat you cannot post to a Cindy group or @mention its members there. '
        + 'If asked, explain that nothing was sent and provide text the user can paste in the target group, '
        + 'where they can select the member to mention.',
      ] : []),
    ],
  };
  opts.botProfileContextPrompt = [
    buildBotStableTier({ ...promptInput, identity: '' }),
    buildBotContextTier(promptInput),
    buildBotVolatileTier(promptInput),
  ].filter(Boolean).join('\n\n');
  opts.botRuntimeProfile = {
    botId: row.botId,
    profileVersion: row.profileVersion,
    skillPolicy: {
      mode: runtimeSkillMode,
      configured: runtimeConfiguredSkills,
      catalog: catalog.map((item) => ({
        name: item.name.trim(),
        ...(item.runtimeCommandName?.trim()
          ? { runtimeCommandName: item.runtimeCommandName.trim() }
          : {}),
        ...(item.path?.trim() ? { path: item.path.trim() } : {}),
        ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
        ...(item.runtimeStatus ? { runtimeStatus: item.runtimeStatus } : {}),
        ...(item.scope?.trim() ? { scope: item.scope.trim() } : {}),
        ...(item.contentSha256 ? { contentSha256: item.contentSha256 } : {}),
      })),
      ...(ownSkills.length > 0
        ? {
            ownSkills: ownSkills.map((item) => ({
              name: item.name,
              ...(item.description ? { description: item.description } : {}),
              path: item.path,
              ...(item.filePath ? { filePath: item.filePath } : {}),
            })),
          }
        : {}),
      ...(ownSkillPluginRoots.length ? { ownSkillPluginRoots } : {}),
    },
    mcpPolicy: {
      mode: runtimeMcpMode,
      configured: runtimeConfiguredMcpServers,
      catalog: mcpCatalog.map((item) => ({ ...item })),
    },
    toolsetPolicy: {
      mode: runtimeToolsetMode,
      configured: runtimeConfiguredToolsets,
      catalog: toolsetCatalog.map((item) => ({ ...item })),
    },
    ...(projectContext ? { projectContext: true } : {}),
  };
  const preparedAt = Date.now();
  const resolutionStatus =
    !skillCatalogAvailable ||
    unavailableSkills.length > 0 ||
    unavailableMcpServers.length > 0 ||
    unavailableToolsets.length > 0 ||
    memoryRefs.some((ref) => ref.status === 'unavailable')
      ? 'degraded'
      : 'applied';
  const snapshotId = randomUUID();
  const profileProvenance = {
    botId: row.botId,
    version: row.profileVersion,
    identitySha256: createHash('sha256').update(identity, 'utf8').digest('hex'),
    userContextSha256: createHash('sha256').update(userContextSource, 'utf8').digest('hex'),
  };
  const executionProvenance = {
    agentKind: opts.agentKind,
    model: opts.model,
    providerId: typeof opts.providerId === 'string' ? opts.providerId : null,
    effort: typeof opts.effort === 'string' ? opts.effort : null,
    fastMode: (opts.fastMode === 'ultrafast' ? 'ultrafast' : opts.fastMode === true),
    permissionMode: opts.permissionMode,
    workspaceKind: opts.workspaceKind,
    remote: Boolean(opts.remoteHostId),
  };
  const configuredJson = JSON.stringify({
    schemaVersion: 1,
    profile: profileProvenance,
    execution: executionProvenance,
    skillMode,
    skills: configuredSkills,
    memory: config.memory !== false,
    userContext: userContextSource.length > 0,
    mcpMode,
    mcpServers: configuredMcpServers,
    toolsetMode,
    toolsets: configuredToolsets,
  });
  // An unreadable catalog says nothing new: keep the last known resources so a transient failure
  // (and its recovery, or a second failure) does not look like a change and rebuild a working session.
  const mcpResources = mcpCatalogUnreadable && Array.isArray(previousResolved?.mcpResources)
    ? previousResolved.mcpResources
    : resolvedMcpServers.map((name) => {
      const entry = mcpCatalog.find((item) => item.name === name);
      return { name, generation: entry?.generation ?? null };
    });
  const toolsetResources = toolsetCatalogUnreadable && Array.isArray(previousResolved?.toolsetResources)
    ? previousResolved.toolsetResources
    : resolvedToolsets.map((id) => {
      const entry = toolsetCatalog.find((item) => item.id === id);
      return { id, version: entry?.version ?? null };
    });
  const runtimeEpochSha256 = createHash('sha256').update(JSON.stringify({
    profileVersion: row.profileVersion,
    profilePrompt: opts.botProfilePrompt ?? '',
    contextPrompt: opts.botProfileContextPrompt ?? '',
    userProfilePrompt: opts.botUserProfilePrompt ?? '',
    // All live chats compare this epoch before their next input. Shared learning
    // must invalidate their frozen indexes even when the Profile did not change.
    memoryIndex: opts.makerMemoryIndexSnapshot ?? '',
    skillResources: resolvedSkillEntries.map((entry) => ({
      name: entry.runtimeCommandName?.trim() || entry.name.trim(),
      path: entry.path?.trim() || null,
      sha256: entry.contentSha256 ?? null,
    })),
    botOwnSkillResources: ownSkills.map((entry) => ({
      name: entry.name, path: entry.path, description: entry.description, updatedAt: entry.updatedAt ?? null,
    })),
    mcpResources,
    toolsetResources,
  }), 'utf8').digest('hex');
  const resolvedJson = JSON.stringify({
    schemaVersion: 1,
    profile: profileProvenance,
    execution: executionProvenance,
    skills: resolvedSkills,
    skillCatalogAvailable,
    unavailableSkills,
    mcpServers: resolvedMcpServers,
    unavailableMcpServers,
    toolsets: resolvedToolsets,
    unavailableToolsets,
    disabledToolsets,
    memoryScopeKey: opts.makerMemoryScopeKey ?? null,
    memoryRefs,
    skillResources: resolvedSkillEntries.map((entry) => ({
      name: entry.runtimeCommandName?.trim() || entry.name.trim(),
      path: entry.path?.trim() || null,
      sha256: entry.contentSha256 ?? null,
    })),
    // 刻意与 skillResources 分开:下面的漂移检查只认那三个 *Resources 键,
    // 伙伴自己写的技能不该把「刚学会就 resume 不了」变成硬错误。
    botOwnSkillResources: ownSkills.map((entry) => ({ name: entry.name, path: entry.path })),
    mcpResources,
    toolsetResources,
    runtimeEpoch: { sha256: runtimeEpochSha256 },
  });
  const previousRuntimeEpoch = previousResolved
    ? parseObject(
        typeof previousResolved.runtimeEpoch === 'string'
          ? previousResolved.runtimeEpoch
          : JSON.stringify(previousResolved.runtimeEpoch ?? {}),
      )
    : null;
  const runtimeEpochBaseline = followsProfile && previousSnapshot !== undefined;
  const runtimeEpochChanged = runtimeEpochBaseline && previousSnapshot
    ? previousSnapshot.profileVersion !== row.profileVersion
      || previousRuntimeEpoch?.sha256 !== runtimeEpochSha256
    : false;
  if (previousSnapshot && !followsProfile) {
    if (!previousResolved) {
      throw Object.assign(
        new Error('Bot runtime snapshot is invalid'),
        { code: 'BOT_RUNTIME_SNAPSHOT_INVALID' },
      );
    }
    const currentResolved = parseObject(resolvedJson);
    for (const key of ['skillResources', 'mcpResources', 'toolsetResources'] as const) {
      if (Array.isArray(previousResolved[key])) {
        const previousFingerprint = JSON.stringify(previousResolved[key]);
        const currentFingerprint = JSON.stringify(currentResolved[key]);
        if (previousFingerprint === currentFingerprint) continue;
        throw Object.assign(
          new Error('Bot runtime resources changed after this task was frozen'),
          { code: 'BOT_RUNTIME_RESOURCE_DRIFT' },
        );
      }
    }
  }
  if (options.persistSnapshot !== false && !syntheticPendingCollab) {
    await getDbClient().tx('bots.prepareRuntime', {
      snapshot: {
        id: snapshotId,
        botId: row.botId,
        sessionId: opts.id!,
        profileVersion: row.profileVersion,
        agentKind: opts.agentKind,
        workingDir: opts.workingDir,
        memoryScopeKey: opts.makerMemoryScopeKey ?? null,
        configuredJson,
        resolvedJson,
        preparedAt,
      },
      eventId: randomUUID(),
      eventPayloadJson: JSON.stringify({
          snapshotId,
          profileVersion: row.profileVersion,
          agentKind: opts.agentKind,
          resolutionStatus,
          unavailableSkills,
          unavailableMcpServers,
          unavailableToolsets,
          unavailableMemoryRefs: memoryRefs
            .filter((ref) => ref.status === 'unavailable')
            .map((ref) => ref.kind),
        }),
    });
  }
  return {
    snapshotId,
    botId: row.botId,
    sessionId: opts.id,
    profileVersion: row.profileVersion,
    resolutionStatus,
    configuredSkills,
    resolvedSkills,
    unavailableSkills,
    resolvedSkillEntries,
    skillCatalogAvailable,
    skillMode,
    configuredMcpServers,
    resolvedMcpServers,
    unavailableMcpServers,
    mcpMode,
    configuredToolsets,
    resolvedToolsets,
    unavailableToolsets,
    disabledToolsets,
    toolsetMode,
    memoryRefs,
    runtimeEpochChanged,
    runtimeEpochBaseline,
  };
}
