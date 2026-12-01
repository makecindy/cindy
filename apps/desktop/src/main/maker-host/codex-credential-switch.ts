import { CredentialModeSwitchBusyError, CodexCredentialModeSwitchBusyError, isCredentialModeSwitchBusyError } from './credentialSwitchError.js';
export { CredentialModeSwitchBusyError, CodexCredentialModeSwitchBusyError, isCredentialModeSwitchBusyError } from './credentialSwitchError.js';
import { isOpenAiSubscriptionProvider, providerCatalogId, sourceProviderForPreset } from '@cindy/model-providers';
import {
  canReuseCodexHostForCredentialMode,
  canReuseHostForCredentialMode,
  isCindyProviderCodexRemoteCompactionRoute,
  resolveAgentCredentialMode as resolveBaseCredentialMode,
  type AgentCredentialMode,
  type AgentKind,
  type EngineKind,
} from '@cindy/maker-core';

import { claudeToolSearchMode } from './claude-behavior-flags.js';
import { readUserToolSearchOverride } from './claude-user-tool-search.js';
import { isAnthropicWireModel } from './claude-gateway-config.js';
import { hasClaudeNativeLogin } from './claude-native-auth.js';
import {
  CODEX_CINDY_COMPACT_PROVIDER_ID,
  CODEX_SUMMARY_COMPACT_PROVIDER_ID,
  CODEX_GATEWAY_PROVIDER_ID,
  CODEX_OPENAI_COMPACT_PROVIDER_ID,
} from './codex-gateway-config.js';
import {
  crossesCodexAppliedCustomProviderIdentity,
  deriveCodexCustomProviderRoutes,
  isAppliedCodexCustomProviderIdentity,
  resolveCodexCustomProviderModelProviderId,
} from './codex-custom-provider-route.js';
import type { CodexProxyAuthInjection } from './codex-proxy-host.desktop.js';
import { withRehydrateCloseSuppressed } from './rehydrateCloseSuppression.js';
import { getActiveCatalog } from './active-catalog.js';
import { isPoolSessionExecutionCurrent, readPoolSessionExecution } from '../subscription-accounts/session.js';

function resolveAgentCredentialMode(input: Parameters<typeof resolveBaseCredentialMode>[0]): AgentCredentialMode | undefined {
  if (input.agentKind === 'codex' && getActiveCatalog().providers.some((provider) => {
    if (provider.id !== input.providerId) return false;
    // 拆出来的 OpenAI 订阅来源只有 subscriptionPool，没有 auth.native。
    // 它和内置 openai 共用 cindy_openai 线程家族，不能按普通供应商期待 cindy_gateway。
    return provider.auth.native === 'codex' || isOpenAiSubscriptionProvider(provider);
  })) return 'oauth-bearer';
  return resolveBaseCredentialMode(input);
}

export interface ShouldCloseSessionForCredentialSwitchInput {
  appliedClaudeToolSearch?: string;
  sessionId?: string;
  agentKind: AgentKind;
  remoteHostId?: string | null;
  currentProviderId: string | null;
  nextProviderId: string | null;
  currentModel: string;
  nextModel: string;
  /**
   * 当前 Codex host 是否明确经 loopback proxy 出口。
   * provider-oauth 依赖 proxy 做供应商 OAuth 注入和 model rewrite；未知状态按 false 处理。
   */
  currentCodexProxyActive?: boolean | null;
  /**
   * 当前 Codex thread 由 app-server 的 start/resume 响应确认的 model provider。
   * 它是 thread 级冻结身份，不能用可能已被 UI 提前覆盖的 provider store 代替。
   */
  currentCodexThreadModelProviderId?: string | null;
  /** 当前 host 的独立 Subagent 路由是否兼容 Cindy Codex 远程压缩。 */
  currentCodexCindyRemoteCompactionCompatible?: boolean | null;
  /**
   * 当前本地 Codex app-server spawn 的鉴权注入形态(getCodexProxyAuthInjectionState())。
   * 用于把隐式来源(resolveAgentCredentialMode 解析出 undefined)落到实际凭证家族,
   * 让「远端压缩身份边界」判定更精确。不传 / null 时按未知处理:隐式一侧无法证明
   * 不跨边界,凡与另一侧家族不同即保守关会话重建(正确性优先于热切)。
   */
  codexAuthInjection?: CodexProxyAuthInjection | null;
}

/** spawn 鉴权注入形态 → 会话凭证家族(与 resolveAgentCredentialMode 值域同构)。 */
function credentialFamilyFromAuthInjection(
  injection: CodexProxyAuthInjection | null | undefined,
): AgentCredentialMode | undefined {
  if (injection === 'oauth-bearer') return 'oauth-bearer';
  if (injection === 'env-key') return 'gateway-key';
  if (injection === 'provider-oauth') return 'provider-oauth';
  return undefined;
}

interface LocalAgentSession {
  codexHostKey?: string;
  id: string;
  // Only compared with 'codex'; plugin-engine tasks are never Codex hosts.
  agentKind: EngineKind;
  remoteHostId?: string | null;
  isTurnRunning?: () => boolean;
}

interface LocalCredentialModeSwitchMaker {
  listActiveSessions: () => LocalAgentSession[];
  closeSession: (sessionId: string, reason?: 'runtime-refresh') => Promise<void>;
}

export interface PrepareLocalCodexCredentialModeSwitchInput {
  /** Restrict arbitration to the host being replaced, preserving sibling hosts. */
  hostKey?: string;
  /** Hosts selected by the credential-change guard, including isolated hosts. */
  hostKeys?: readonly string[];
  maker: LocalCredentialModeSwitchMaker;
  isSessionInTurn?: (sessionId: string) => boolean;
  signal?: AbortSignal;
  /** 仅用于错误信息可观测性:本次切换的方向(fromMode → toMode)。 */
  fromMode?: string;
  /** 当前 host 的归一化生效形态(fromMode 是原始登记值,隐式来源时为 undefined)。 */
  fromModeEffective?: string;
  toMode?: string;
}

export interface PrepareLocalCodexCredentialModeSwitchResult {
  closedSessionIds: string[];
}

export interface PrepareLocalSessionCredentialModeSwitchInput {
  maker: LocalCredentialModeSwitchMaker;
  sessionId: string;
  isSessionInTurn?: (sessionId: string) => boolean;
  signal?: AbortSignal;
}

export interface PrepareLocalSessionCredentialModeSwitchResult {
  closedSessionIds: string[];
}


function normalizeProviderId(providerId: string | null | undefined): string | null {
  const trimmed = providerId?.trim();
  return trimmed || null;
}

export function readCodexPoolExecution(input: Pick<ShouldCloseSessionForCredentialSwitchInput,
  'sessionId' | 'agentKind' | 'remoteHostId'>) {
  return input.agentKind === 'codex' && !input.remoteHostId
    ? readPoolSessionExecution(input.sessionId) : undefined;
}

function poolExecutionMatchesSwitch(
  execution: NonNullable<ReturnType<typeof readCodexPoolExecution>>,
  input: ShouldCloseSessionForCredentialSwitchInput,
): boolean {
  return normalizeProviderId(input.currentProviderId) === execution.providerId &&
    isPoolSessionExecutionCurrent(input.sessionId, execution, normalizeProviderId(input.nextProviderId), input.nextModel);
}

/** Translate only the engine-facing comparison, never the task's selected source or grant. */
export function crossesCodexSessionCustomProviderIdentity(input: ShouldCloseSessionForCredentialSwitchInput): boolean {
  const execution = readCodexPoolExecution(input);
  return crossesCodexAppliedCustomProviderIdentity({
    agentKind: input.agentKind,
    remoteHostId: input.remoteHostId,
    currentCodexProxyActive: input.currentCodexProxyActive,
    currentThreadModelProviderId: input.currentCodexThreadModelProviderId,
    targetProviderId: execution && poolExecutionMatchesSwitch(execution, input)
      ? execution.connectionId : input.nextProviderId,
    targetModel: input.nextModel,
  });
}

/**
 * 本地 proxy 模式下，新 thread 在该路由上会被 Cindy 赋予的内置 model provider 身份。
 * 与 Codex 侧 startSession 的选择一致：Cindy codex/* → cindy_codex（子代理路由不兼容时
 * cindy_gateway），订阅直连 → cindy_openai，其它已知凭证家族 → cindy_gateway；
 * 推不出凭证家族时返回 null。自定义供应商身份不在此列。
 */
function expectedCodexBuiltinThreadModelProviderId(input: {
  providerId: string | null;
  model: string;
  codexAuthInjection?: CodexProxyAuthInjection | null;
  cindyRemoteCompactionCompatible?: boolean | null;
}): string | null {
  if (isCindyProviderCodexRemoteCompactionRoute({ providerId: input.providerId, model: input.model })) {
    return input.cindyRemoteCompactionCompatible === false
      ? CODEX_GATEWAY_PROVIDER_ID
      : CODEX_CINDY_COMPACT_PROVIDER_ID;
  }
  const mode = resolveAgentCredentialMode({ agentKind: 'codex', providerId: input.providerId, model: input.model })
    ?? credentialFamilyFromAuthInjection(input.codexAuthInjection);
  if (mode === 'oauth-bearer') return CODEX_OPENAI_COMPACT_PROVIDER_ID;
  return mode !== undefined ? CODEX_GATEWAY_PROVIDER_ID : null;
}

/**
 * 导入到 Cindy 的 Codex thread 应记录的 model provider 身份。外部 Codex 记录的是
 * 它自己的身份（如 openai），Cindy 的 app-server 按当前路由的身份恢复，两者不同会被
 * 拒绝；导入副本归 Cindy 所有，按导入时的路由写成 Cindy 会用的身份。
 */
export function codexImportedThreadModelProviderId(input: {
  providerId: string | null;
  model: string;
  codexAuthInjection?: CodexProxyAuthInjection | null;
}): string {
  return resolveCodexCustomProviderModelProviderId(
    deriveCodexCustomProviderRoutes(getActiveCatalog()),
    input.providerId,
    input.model,
  ) ?? expectedCodexBuiltinThreadModelProviderId(input) ?? CODEX_GATEWAY_PROVIDER_ID;
}

/**
 * app-server 已确认的 Codex thread provider 是否与指定路由期望的身份冲突。
 *
 * 调用方可把「下一目标路由」传进来判断是否需要重建，也可把「当前 provider store
 * 路由」传进来区分 store/thread 已经错配，避免把仅需关闭单个 thread 的修复扩大成
 * shared-host 凭证切换。
 */
export function isCodexThreadModelProviderIdentityMismatch(
  input: ShouldCloseSessionForCredentialSwitchInput,
): boolean {
  const execution = readCodexPoolExecution(input);
  if (execution && !poolExecutionMatchesSwitch(execution, input)) return true;
  return codexThreadIdentityMismatch(execution ? { ...input, nextProviderId: execution.connectionId } : input);
}

function codexThreadIdentityMismatch(input: ShouldCloseSessionForCredentialSwitchInput): boolean {
  if (input.remoteHostId || input.agentKind !== 'codex' || input.currentCodexProxyActive !== true) {
    return false;
  }

  if (
    crossesCodexAppliedCustomProviderIdentity({
      agentKind: input.agentKind,
      remoteHostId: input.remoteHostId,
      currentCodexProxyActive: input.currentCodexProxyActive,
      currentThreadModelProviderId: input.currentCodexThreadModelProviderId,
      targetProviderId: input.nextProviderId,
      targetModel: input.nextModel,
    })
  ) {
    return true;
  }

  // This native identity records a sticky summary fallback, not a broken route.
  if (input.currentCodexThreadModelProviderId === CODEX_SUMMARY_COMPACT_PROVIDER_ID) return false;

  const nextProviderId = normalizeProviderId(input.nextProviderId);
  const effectiveNextMode = resolveAgentCredentialMode({
    agentKind: input.agentKind,
    providerId: nextProviderId,
    model: input.nextModel,
  }) ?? credentialFamilyFromAuthInjection(input.codexAuthInjection);
  const expectedThreadModelProviderId = expectedCodexBuiltinThreadModelProviderId({
    providerId: nextProviderId,
    model: input.nextModel,
    codexAuthInjection: input.codexAuthInjection,
    cindyRemoteCompactionCompatible: input.currentCodexCindyRemoteCompactionCompatible,
  });
  const actualThreadModelProviderId = normalizeProviderId(input.currentCodexThreadModelProviderId);
  const actualIsAppliedCustomProviderIdentity = isAppliedCodexCustomProviderIdentity(
    actualThreadModelProviderId,
  );
  const targetProvider = getActiveCatalog().providers.find(
    (provider) => provider.id === nextProviderId,
  );
  const targetCatalogId = targetProvider ? providerCatalogId(targetProvider) : null;
  const targetRawProviderIds = new Set(
    targetProvider?.models.codex?.flatMap((model) => [
      model.catalogPresetId,
      model.catalogPresetId ? sourceProviderForPreset(model.catalogPresetId) : undefined,
      model.api === 'azure-openai-responses' ? 'azure' : undefined,
    ].filter((id): id is string => typeof id === 'string')) ?? [],
  );
  // Older app-server versions may report the logical provider id directly
  // (for example `openai`) instead of Cindy's materialized `cindy_openai`
  // alias. Account-specific OpenAI ids also share the catalog identity
  // `openai`; when the target catalog identity matches, only a route crossing
  // needs a rebuild.
  const actualMatchesTargetLogicalProvider =
    actualThreadModelProviderId !== null &&
    (actualThreadModelProviderId === nextProviderId ||
      actualThreadModelProviderId === targetCatalogId ||
      targetRawProviderIds.has(actualThreadModelProviderId) ||
      (nextProviderId === null &&
        effectiveNextMode === 'oauth-bearer' &&
        actualThreadModelProviderId === 'openai'));
  // The app-server may report a provider id that is not one of Cindy's
  // materialized identities (for example `openai`, Azure, or a custom provider).
  // It is still a sticky thread identity. Treating those ids as unknown lets a
  // live thread cross into the Cindy gateway and keeps sending old response-item
  // ids to the new route, which fails with `Item ... not found` when `store=false`.
  // A missing id is the only case where there is no identity to compare.
  return (
    !actualIsAppliedCustomProviderIdentity &&
    !actualMatchesTargetLogicalProvider &&
    actualThreadModelProviderId !== null &&
    expectedThreadModelProviderId !== null &&
    actualThreadModelProviderId !== expectedThreadModelProviderId
  );
}

function isLocalSession(session: LocalAgentSession): boolean {
  return !session.remoteHostId;
}

function isLocalCodexSession(session: LocalAgentSession): boolean {
  return session.agentKind === 'codex' && !session.remoteHostId;
}

/**
 * 本地会话「凭证切换视角」的 busy 判定:live session 自报 turn 运行中,或宿主的
 * turn 活动 tracker 认为在 turn 内。runtimeSetModel / PendingCredentialSwitchService
 * 与本模块共用这一份定义 —— busy 语义变化(如未来纳入 steer/interrupt 中间态)
 * 只改这里。
 */
export function isLocalSessionBusy(
  session: Pick<LocalAgentSession, 'id' | 'isTurnRunning'>,
  isSessionInTurn?: (sessionId: string) => boolean,
): boolean {
  return session.isTurnRunning?.() === true || isSessionInTurn?.(session.id) === true;
}

const isSessionBusy = isLocalSessionBusy;

function throwIfCredentialSwitchAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error('credential mode switch aborted');
  }
}

/**
 * 判断运行中的本地会话是否必须关闭后重建。
 *
 * provider route 可以在空闲时或 turn 边界热切，但 agent 子进程的凭证形态是 spawn-time 状态；
 * 只要旧/新来源解析出的 credential family 不同，就不能继续复用当前进程。
 * Pi 的实际启动输入和目录刷新能力由该会话的 previewModelSwitch 判定，
 * 不能用来源身份或凭证家族代替原生运行时的判断。
 */
export function shouldCloseSessionForCredentialSwitch(
  input: ShouldCloseSessionForCredentialSwitchInput,
): boolean {
  if (input.remoteHostId) return false;

  if (input.agentKind === 'pi') return false;

  const execution = readCodexPoolExecution(input);
  // A reservation for a different logical source or an unusable account must not be reused,
  // even if the target happens to have the same thread identity or credential family.
  if (execution && !poolExecutionMatchesSwitch(execution, input)) return true;
  const currentProviderId = execution?.connectionId ?? normalizeProviderId(input.currentProviderId);
  const nextProviderId = execution?.connectionId ?? normalizeProviderId(input.nextProviderId);
  const currentMode = resolveAgentCredentialMode({
    agentKind: input.agentKind,
    providerId: currentProviderId,
    model: input.currentModel,
  });
  const nextMode = resolveAgentCredentialMode({
    agentKind: input.agentKind,
    providerId: nextProviderId,
    model: input.nextModel,
  });

  if (input.agentKind === 'claude-code') {
    const providers = getActiveCatalog().providers;
    const current = providers.find(provider => provider.id === currentProviderId);
    const next = providers.find(provider => provider.id === nextProviderId);
    // Native Claude tokens and account IDs are frozen in the spawn env. Equal
    // credential families do not make two accounts interchangeable in a live process.
    if (currentProviderId !== nextProviderId && [current, next].some(
      provider => provider && providerCatalogId(provider) === 'anthropic',
    )) return true;
    // 未指定来源的会话在没有网关 key 时,Anthropic 模型跑在本机 Claude Code 登录上(CLI 直连,
    // 进程里没有 proxy 地址),其它模型经 proxy。是哪种取决于 spawn 那一刻,这里回看不到:
    // 订阅已连接时,隐式一侧换来源、或在 Anthropic 与非 Anthropic 模型之间切换,一律重建。
    if (
      (currentProviderId === null || nextProviderId === null) &&
      (currentProviderId !== nextProviderId ||
        isAnthropicWireModel(input.currentModel) !== isAnthropicWireModel(input.nextModel)) &&
      hasClaudeNativeLogin()
    ) return true;
    // Tool Search is also spawn-time state, independent of the credential family.
    if (currentProviderId !== nextProviderId || input.currentModel !== input.nextModel) {
      const target = readUserToolSearchOverride() ?? claudeToolSearchMode(nextProviderId, nextMode, next?.auth.native, next?.routing['claude-code']?.supportsDeferredTools);
      const applied = input.appliedClaudeToolSearch ?? claudeToolSearchMode(currentProviderId, currentMode, current?.auth.native, current?.routing['claude-code']?.supportsDeferredTools);
      if (applied !== target) return true;
    }
  }

  // ── 远端压缩身份边界(codex, proxy-active)────────────────────────────────
  // oauth spawn 的订阅直连 thread 以 OpenAI 身份 provider 创建(codex 据此走
  // OpenAI 远端压缩),而 provider 身份是 thread 级冻结、settings/update 改不了;
  // 网关 / xAI 等上游不支持远端压缩且失败无本地回退。因此凡切换跨过
  // oauth-bearer(订阅直连)家族边界,必须关会话、由下一次发送按新路由 resume
  // 重建 thread(resume 会按新家族重新决定 provider 身份)。这有意收窄了
  // 方案 A 的「oauth 超集 host 热切 gateway-key / provider-oauth 会话」范围:
  // host 仍复用不重建,只是该会话自身要走关闭重建。隐式来源解析不出家族且
  // 未提供 codexAuthInjection 时按未知处理 → 与另一侧不同即保守关闭。
  if (input.agentKind === 'codex' && input.currentCodexProxyActive === true) {
    const fallbackFamily = credentialFamilyFromAuthInjection(input.codexAuthInjection);
    const effCurrent = currentMode ?? fallbackFamily;
    const effNext = nextMode ?? fallbackFamily;

    // provider store 可能先于运行时切换被 UI/持久层覆盖。此时仅比较 currentMode/nextMode
    // 会把两边误判为同一家族，并在仍绑定 cindy_openai 的 thread 上热切 DeepSeek/xAI/XD。
    // start/resume 响应才是 thread 身份的事实源；与目标身份不一致就必须 close + resume。
    if (codexThreadIdentityMismatch({ ...input, nextProviderId })) {
      return true;
    }
    const mayTouchRemoteCompaction =
      effCurrent === 'oauth-bearer' || effNext === 'oauth-bearer' ||
      effCurrent === undefined || effNext === undefined;
    if (effCurrent !== effNext && mayTouchRemoteCompaction) return true;
  }

  if (
    input.agentKind === 'codex' &&
    nextMode === 'provider-oauth' &&
    currentMode !== 'provider-oauth' &&
    input.currentCodexProxyActive !== true
  ) {
    return true;
  }
  if (
    input.agentKind === 'codex' &&
    nextMode === 'provider-oauth' &&
    input.currentCodexProxyActive === true
  ) {
    return false;
  }

  if (input.agentKind === 'codex' && input.currentCodexProxyActive === true) {
    // 方案 A:proxy-active 的 oauth-bearer host 是订阅超集,可直接承载 gateway-key
    // 会话；反向仍不成立。provider-oauth 的既有热切语义由上方分支保留。
    return !canReuseCodexHostForCredentialMode(currentMode, nextMode);
  }

  return !canReuseHostForCredentialMode(currentMode, nextMode);
}

/**
 * 准备切换单个本地 agent 会话的凭证形态。
 *
 * Claude Code 是 per-session 子进程：只需要关当前会话，下一次 send 会按新来源重建。
 */
export async function prepareLocalSessionCredentialModeSwitch(
  input: PrepareLocalSessionCredentialModeSwitchInput,
): Promise<PrepareLocalSessionCredentialModeSwitchResult> {
  throwIfCredentialSwitchAborted(input.signal);
  const session = input.maker
    .listActiveSessions()
    .find((candidate) => candidate.id === input.sessionId);
  if (!session || !isLocalSession(session)) return { closedSessionIds: [] };
  if (isSessionBusy(session, input.isSessionInTurn)) {
    throw new CredentialModeSwitchBusyError([session.id]);
  }

  await withRehydrateCloseSuppressed(session.id, async () => {
    throwIfCredentialSwitchAborted(input.signal);
    await input.maker.closeSession(session.id, 'runtime-refresh');
  });
  return { closedSessionIds: [session.id] };
}

/**
 * 准备切换本地 Codex shared app-server 的凭证形态。
 *
 * shared host 被替换前，所有本地 Codex live session 都必须先退出订阅；
 * 否则底层 host.retire 会杀进程但不会走 Session.close，UI 会留下 busy/stale 状态。
 */
export async function prepareLocalCodexCredentialModeSwitch(
  input: PrepareLocalCodexCredentialModeSwitchInput,
): Promise<PrepareLocalCodexCredentialModeSwitchResult> {
  throwIfCredentialSwitchAborted(input.signal);
  const localCodexSessions = input.maker.listActiveSessions().filter((session) =>
    isLocalCodexSession(session) &&
    (input.hostKey === undefined || (session.codexHostKey ?? 'local') === input.hostKey)
    && (input.hostKeys === undefined || input.hostKeys.includes(session.codexHostKey ?? 'local')),
  );
  const busySessions = localCodexSessions.filter((session) =>
    isSessionBusy(session, input.isSessionInTurn),
  );
  if (busySessions.length > 0) {
    throw new CodexCredentialModeSwitchBusyError(
      busySessions.map((session) => session.id),
      {
        fromMode: input.fromMode,
        fromModeEffective: input.fromModeEffective,
        toMode: input.toMode,
      },
    );
  }

  const closedSessionIds: string[] = [];
  for (const session of localCodexSessions) {
    throwIfCredentialSwitchAborted(input.signal);
    await withRehydrateCloseSuppressed(session.id, async () => {
      throwIfCredentialSwitchAborted(input.signal);
      await input.maker.closeSession(session.id, 'runtime-refresh');
    });
    closedSessionIds.push(session.id);
  }
  return { closedSessionIds };
}
