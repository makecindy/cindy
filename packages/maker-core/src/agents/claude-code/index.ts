import { isOrcaWorkerVendorOptions, ORCA_WORKER_USER_QUESTION_DENIAL } from '@cindy/maker-shared/session-identity';
import { LIBRARY_READ_ROOT, withLibraryNativeReadContext } from '../shared/library-native-read.js';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type NativeSubscriptionAccount } from '../../interfaces/auth-adapter.js';
import { claudeProfileSessionStore } from './profile-session-store.js';
import { claudeToolLifecycleHooks } from './tool-lifecycle-hooks.js';
import { claudeNativeRecoveryHooks } from './native-recovery-hooks.js';
import { promises as fs } from 'node:fs';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import {
  createSdkMcpServer,
  tool as sdkTool,
  query as sdkQuery,
  forkSession as sdkForkSession,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  Query,
  CanUseTool,
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  McpServerConfig,
  PermissionUpdate,
  PreToolUseHookInput,
  Settings,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { GITHUB_QUERY_UNAVAILABLE_TEXT, isGithubProjectQuery, resolveProjectQueryToolInput, SNAPSHOT_QUERY_TOOL, runProjectQuery } from '../shared/project-query.js';
import { SNAPSHOT_CHECKOUT_DESCRIPTION, SNAPSHOT_CHECKOUT_HINT, snapshotCheckoutConfirmation } from '../shared/snapshot-checkout-text.js';
import { discoverSubagentDefinitions } from './subagent-definitions.js';
import { spawnObservedClaudeProcess } from './local-process-spawn.js';
import { ClaudeProcessExitDiagnostics } from './process-exit-diagnostics.js';
import { claudeLongLivedTokenFile, claudeLongLivedTokenFileVersion } from './cli-login-status.js';
import { claudeMcpServerToolsReport } from './mcp-server-tools.js';
import { callClaudeToolCatalog } from './native-tool-catalog.js';
import {
  canonicalMcpFingerprint,
  diffMcpFingerprints,
} from '../../mcp-hot-mount.js';
import {
  buildStartupContextFootprint,
  deriveContextSessionMode,
} from '../shared/context-footprint.js';
import {
  reportSubagentModelDiagnostics,
  resolveSubagentModelDefault,
  type ResolveSubagentModelDefaultResult,
} from './subagent-model-default.js';
import {
  buildClaudeSubagentModelGuardHooks,
  claudeSubagentModelWithContextWindow,
  normalizeClaudeSubagentModel,
} from './subagent-model-access.js';
import Anthropic, { APIError } from '@anthropic-ai/sdk';

import {
  BaseAgent,
  LOCAL_AGENT_CLIENT,
  OneShotError,
  AgentNotAuthenticatedError,
  AgentStartupStoppedError,
  AgentStartupCleanupPendingError,
  TurnDispatchCancelledError,
  TurnDispatchRejectedError,
  TurnPermissionPolicyUnsupportedError,
  PINNED_SKILL_INVOCATION,
  ASYNC_QUESTION_ANSWER,
  DEVICE_HOSTED_GUEST_ROUTE_HEADER,
  type AgentSessionHandle,
  type AgentDeps,
  type ClaudeQueryCommandGateBinding,
  type ModelCompactionPolicy,
  type StartSessionOptions,
  type OneShotOptions,
  type RefreshLocalModelsOptions,
  assertModelRefreshCurrent,
  type SendOptions,
  type TurnPermissionPolicy,
  type TurnContinuationCancellationReason,
  isolatedBotProfile,
} from '../base-agent.js';
import { preparePinnedClaudeSkillInvocation } from './pinned-skill-invocation.js';
import { markSessionSendTerminal } from '../../session-send-terminal.js';
import { isBotMcpServerAllowed } from '../shared/bot-runtime-policy.js';
import { ORCA_DISCOVERY_PROMPT, SYSTEM_PROMPT_APPEND as MAKER_SYSTEM_PROMPT_APPEND } from './system-prompt-append.js';
import { loadMemoryContext } from '../../memory/context.js';
import { resolveMemoryScopeKey } from '../../memory/scope-resolver.js';
import type {
  Capabilities,
  EffortDescriptor,
  ModelDescriptor,
  PermissionModeDescriptor,
} from '../../types/capabilities.js';
import type {
  AgentEvent,
  InteractionResolver,
  InteractionRequest,
  InteractionDecision,
  InteractionDismissedEvent,
  AskUserQuestionItem,
  UsageSnapshot,
  RewindFilesResult,
  RewindCommitOptions,
  ForkSdkSessionOptions,
  ForkSdkSessionResult,
} from '../../types/events.js';
import { isTerminalAgentErrorEvent } from '../../types/events.js';
import type { UserMessage } from '../../types/common.js';
import {
  capabilitySelectionAddedByPlanEdit,
  findClaudeMcpCapabilityRoute,
  isCapabilityRouteInvocationAllowed,
  withoutUserMcpRoutes,
} from '../../types/capability-routing.js';
import { createAsyncQueue, type AsyncQueue } from '../shared/async-queue.js';
import { AutoCompactController, isDeterministicHostCompactFailure } from '../shared/auto-compact-controller.js';
import { resolveMcpToolTarget } from '../shared/mcp-tool-target.js';
import { scanClaudeAtResources, scanClaudeSlashCommands } from '../shared/palette-scanner.js';
import { scanRemoteClaudeSkills } from '../shared/remote-skill-scanner.js';
import { UsageTracker } from '../shared/usage-tracker.js';
import { getDefaultImageResizer } from '../shared/image-resizer.js';
import { formatManagedImageReferences } from '../shared/managed-image-reference.js';
import { pickTurnStartStatus, type OneShotState } from '../shared/turn-start-phrases.js';
import { ToolLoopGuard } from '../shared/loop-guard.js';
import {
  ToolLoopMonitor,
  type HardToolLoopVerdict,
  type ToolLoopReviewBudget,
} from '../shared/tool-loop-review.js';
import {
  applyExploreInheritCapEnv,
  applyClaudeEntrypoint,
  applySubagentModelEnv,
  buildClaudeEnv,
  applyClaudeContextWindow,
  exploreInheritCapEnvNeedsSync,
  REMOTE_ROUTE_OVERRIDE_ENV_KEYS,
} from './env-builder.js';
import {
  findWorkspaceSettingsOverride,
  workspaceConfigChangeBlockReason,
  workspaceSettingsOverrideMessage,
} from './workspace-settings-guard.js';
import { buildClaudeFlagSettings } from './flag-settings.js';
import { normalizeClaudeContextUsage } from './context-usage.js';
import { materializeClaudeFlagSettings } from './flag-settings-file.js';
import {
  buildClaudeAskUserQuestionCallerProvenanceHooks,
  isClaudeWorkerQuestionTool,
  buildClaudeDisallowedTools,
  buildClaudeOrcaCallerProvenanceHooks,
  buildClaudeLocalToolGuardHooks,
  buildClaudeRemoteOrcaCallerGuards,
  buildClaudeRemoteRootOnlyToolGuards,
  buildClaudeRemoteToolGuards,
  mergeClaudeHookSets,
} from './capability-routing.js';
import { normalizeBuiltinToolForAutoReview } from './auto-review-policy.js';
import {
  annotatePermissionRequestForAutoReview,
  describeLinkedReads,
  composeAutoReviewIntentWithApprovedPlan,
  composeAutoReviewIntentWithClarification,
  createAutoReviewConfirmUndeliveredNotice,
  createAutoReviewUnavailableNotice,
  extractAutoReviewUserIntent,
  appendAutoReviewUserIntent,
  normalizeAutoReviewUserIntent,
  createAutoReviewActionContext,
  createAutoReviewAgentTextTracker,
  isAutoReviewNewUserInput,
  type AutoReviewUserIntent,
  isAutoReviewUnavailableMetadata,
  isSystemPermissionDenialReason,
  formatPermissionDenial,
  resolveAutoReviewDecision,
  sameAutoReviewAuthority,
  withAutoReviewContext,
  toolAutoReviewAction,
  type AutoReviewDecision,
} from '../shared/auto-review-decision.js';
import type { LinkedRead, ReviewableAction } from '../shared/auto-review.js';
import { findLinkedReads, locateOnHost } from '../shared/linked-reads.js';
import {
  resolveAgentCredentialMode,
  resolveEffectiveCredentialModeFromAuthSource,
} from '../credential-mode.js';
import { repairForkedClaudeSessionJsonl, type RepairForkedClaudeJsonlResult } from './fork-jsonl-repair.js';
import { prepareGuestClaudeConfigEnv, removeAccountEmailFromTranscript } from './guest-account-profile.js';
import { ensureClaudeTranscriptInWorkingDir } from './transcript-relocation.js';
import {
  findClaudeSessionJsonl,
  normalizedExistingPath,
  parseClaudeToolResultPath,
} from './claude-projects-fs.js';
import { cleanupClaudeSessionJsonlUnparsedToolBlocks } from './jsonl-unparsed-tool-cleanup.js';
import { normalizeClaudeSessionJsonlToolIds } from './jsonl-tool-id-normalize.js';
import { isClaudeResumeSessionNotFound } from './invalid-resume.js';
import { claudeDoneUsageSnapshot, mapTaskUpdatedStatus, translateSdkMessage, newRuntimeState, tagClaudeUsageSegment, type TurnState, type RuntimeState } from './translator.js';
import { resetClaudeGenerationTiming } from './generation-timing.js';
import { classifyBackgroundCommand, type BackgroundCommandKind } from './background-command-kind.js';
import type { Effort, PermissionMode } from '../../types/common.js';
import { clampEffortToSupported } from '@cindy/model-providers/effort-resolution';
import type {
  ScanAtResourcesOptions,
  ScanAtResourcesResult,
  AgentBuiltinCommand,
  ListAgentSkillsOptions,
  ListAgentSkillsResult,
  ListRuntimeSkillsOptions,
} from '../../types/palette.js';
import { CLAUDE_CODE_AGENT_COMMANDS } from './commands.js';
import type {
  ListCustomizationsOptions,
  ListCustomizationsResult,
} from '../../types/customizations.js';
import type {
  MemoryStatus,
  MemorySetResult,
  MemoryResetResult,
} from '../../types/memory.js';
import type { McpProvider, McpProviderContext } from '../../interfaces/mcp-provider.js';
import { claudeDisabledSkillOverrides, snapshotDisabledSkillLaunch, currentDisabledSkillLaunchPaths } from '../shared/skill-activation.js';
import { scanClaudeCustomizations, scanClaudeRuntimeSkills } from './customization-scanner.js';
import { prepareManagedSkillPlugins } from './managed-skill-plugins.js';
import { scopeClaudeSessionPermissionSuggestions } from './session-permission-suggestions.js';
import { resolveAllowedManagedSkills, snapshotManagedSkillGrants } from '../shared/managed-skill-policy.js';
import {
  REVIEW_SENSITIVE_CREDENTIAL_GLOB_PATTERNS,
  isReviewSensitiveCredentialSelector,
} from '../shared/sensitive-credential-paths.js';
import {
  assertReviewMessageContentPaths,
  confineReadOnlyMessageContent,
  buildReviewReadGrants,
  resolveReviewReadPath,
  type ReviewReadGrant,
} from '../shared/review-read-scope.js';

import {
  DEVICE_HOSTED_DISALLOWED_CLAUDE_TOOLS,
  DEVICE_HOSTED_EXEC_MCP_SERVER,
  DEVICE_HOSTED_GUEST_CLAUDE_TOOLS,
  DEVICE_HOSTED_MCP_TIMEOUT_MS,
  deviceHostedBuiltinToolName,
  deviceHostedClaudeNote,
  deviceHostedGhostRoster,
  deviceHostedGuestAgentDenial,
  deviceHostedGuestClaudeMdExcludes,
  deviceHostedMcpUrl,
  deviceHostedSubagentDenial,
  isInsideDeviceHostedRoot,
  type DeviceHostedAgentToolRule,
} from '../shared/device-hosted.js';
import { parseClaudeAgentToolRule } from '../shared/claude-agent-tool-rule.js';
import { isSensitiveCredentialPath } from '../shared/sensitive-credential-paths.js';
import { classifyShellCommand } from '../shared/auto-review.js';
import { applyMacOsPkillGuardEnv } from '../shared/macos-pkill-guard.js';

type ClaudeSdkEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

function isEmptyZeroTurnSuccessResult(rawMsg: unknown): boolean {
  if (!rawMsg || typeof rawMsg !== 'object') return false;
  const msg = rawMsg as {
    type?: unknown;
    subtype?: unknown;
    is_error?: unknown;
    num_turns?: unknown;
    stop_reason?: unknown;
    terminal_reason?: unknown;
    duration_api_ms?: unknown;
    result?: unknown;
    total_cost_usd?: unknown;
    usage?: {
      input_tokens?: unknown;
      output_tokens?: unknown;
      cache_read_input_tokens?: unknown;
      cache_creation_input_tokens?: unknown;
    } | null;
  };
  if (msg.type !== 'result') return false;
  if (msg.is_error === true) return false;
  if (msg.subtype !== undefined && msg.subtype !== 'success') return false;
  if (msg.num_turns !== 0) return false;
  if (msg.stop_reason !== undefined && msg.stop_reason !== null) return false;
  if (msg.terminal_reason !== undefined && msg.terminal_reason !== null) return false;
  if (typeof msg.duration_api_ms === 'number' && msg.duration_api_ms > 0) return false;
  if (typeof msg.result === 'string' && msg.result.trim().length > 0) return false;
  if (typeof msg.total_cost_usd === 'number' && msg.total_cost_usd > 0) return false;
  if (msg.usage && typeof msg.usage === 'object') {
    const { usage } = msg;
    if (
      (typeof usage.input_tokens === 'number' && usage.input_tokens > 0) ||
      (typeof usage.output_tokens === 'number' && usage.output_tokens > 0) ||
      (typeof usage.cache_read_input_tokens === 'number' && usage.cache_read_input_tokens > 0) ||
      (typeof usage.cache_creation_input_tokens === 'number' && usage.cache_creation_input_tokens > 0)
    ) {
      return false;
    }
  }
  return true;
}

function isSlashCommandUserContent(content: string | ClaudeSdkContentBlock[] | undefined): boolean {
  if (typeof content === 'string') return content.trimStart().startsWith('/');
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && 'type' in block && block.type === 'text' && 'text' in block) {
        const text = block.text;
        if (typeof text === 'string' && text.trim().length > 0) {
          return text.trimStart().startsWith('/');
        }
      }
    }
  }
  return false;
}

export function buildClaudeSystemPromptAppend(parts: {
  makerMemoryRules?: string;
  ghostRosterPrompt?: string;
  hostSystemPrompt?: string;
  makerMemoryIndex?: string;
  botProfilePrompt?: string;
  botProfileContextPrompt?: string;
  botUserProfilePrompt?: string;
  userPrompt?: string;
  answerDeliveryPrompt?: string;
  deviceHostedNote?: string;
}): string {
  return [
    parts.botProfilePrompt,
    parts.answerDeliveryPrompt,
    MAKER_SYSTEM_PROMPT_APPEND,
    parts.deviceHostedNote,
    parts.makerMemoryRules,
    parts.ghostRosterPrompt,
    parts.botProfileContextPrompt,
    parts.hostSystemPrompt,
    parts.makerMemoryIndex,
    parts.botUserProfilePrompt,
    parts.userPrompt,
  ]
    .filter((part): part is string => !!part && part.trim().length > 0)
    .join('\n\n');
}

export function toSdkModelString(model: string, contextWindow?: number | null): string {
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
    const bare = model.endsWith('[1m]') ? model.slice(0, -'[1m]'.length) : model;
    return contextWindow >= 1_000_000 ? `${bare}[1m]` : bare;
  }
  return legacyToSdkModelString(model);
}

function legacyToSdkModelString(model: string): string {
  if (model.includes('/')) {
    if (model === 'codex/gpt-5.5' || model === 'codex/gpt-5.4') return model;
    if (model === 'codex/gpt-5.6-sol' || model === 'codex/gpt-5.6-terra') return model;
    if (model === 'deepseek/deepseek-v4-pro' || model === 'deepseek/deepseek-v4-flash') {
      return `${model}[1m]`;
    }
    if (model === 'z-ai/glm-5.2') return `${model}[1m]`;
    return model;
  }
  if (model === 'claude-opus-5') return 'claude-opus-5[1m]';
  if (model.includes('opus-4-8')) return 'claude-opus-4-8[1m]';
  if (model.includes('opus-4-7')) return 'claude-opus-4-7[1m]';
  if (model.includes('opus-4-6')) return 'claude-opus-4-6[1m]';
  if (model === 'claude-fable-5') return 'claude-fable-5[1m]';
  if (model === 'claude-sonnet-5') return 'claude-sonnet-5[1m]';
  if (model === 'claude-sonnet-4-6') return 'claude-sonnet-4-6[1m]';
  if (model.includes('sonnet')) return `${model}[1m]`;
  if (model === 'gpt-5.5' || model === 'gpt-5.4') return `${model}[1m]`;
  if (model === 'deepseek-v4-flash') return `${model}[1m]`;
  return model;
}

function isProviderRoutedModel(model: string): boolean {
  return !model.startsWith('claude-');
}

function hostOfUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

async function resolveClaudeFileWriteTarget(
  workingDir: string,
  targetPath: string | undefined,
): Promise<string | null> {
  if (!targetPath) return null;
  const absoluteTarget = path.resolve(workingDir, targetPath);
  try {
    return await fs.realpath(absoluteTarget);
  } catch {
    try {
      await fs.lstat(absoluteTarget);
      return null;
    } catch (lstatError) {
      const code = (lstatError as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }
    let ancestor = path.dirname(absoluteTarget);
    for (let depth = 0; depth < 64; depth += 1) {
      try {
        return path.join(await fs.realpath(ancestor), path.relative(ancestor, absoluteTarget));
      } catch {
        try {
          await fs.lstat(ancestor);
          return null;
        } catch (lstatError) {
          const code = (lstatError as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
        }
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return null;
        ancestor = parent;
      }
    }
    return null;
  }
}

async function resolveClaudeWritableRoots(roots: readonly string[]): Promise<string[]> {
  const resolved = await Promise.all(roots.map(async (root) => {
    try {
      return await fs.realpath(path.resolve(root));
    } catch {
      return null;
    }
  }));
  return [...new Set(resolved.filter((root): root is string => root !== null))];
}

function bindClaudeFileWriteTarget(
  toolName: string,
  input: Record<string, unknown>,
  resolvedPath: string | null | undefined,
): Record<string, unknown> {
  if (typeof resolvedPath !== 'string') return input;
  const pathField = toolName === 'NotebookEdit' ? 'notebook_path' : 'file_path';
  return { ...input, [pathField]: resolvedPath };
}

function bindClaudeFileReadTarget(
  toolName: string,
  input: Record<string, unknown>,
  linkedReads: readonly LinkedRead[],
  blockedPath: string | undefined,
): Record<string, unknown> {
  const pathField = { Read: 'file_path', NotebookRead: 'notebook_path', LS: 'path', Grep: 'path' }[toolName];
  const [linkedRead] = linkedReads;
  return pathField && linkedRead && linkedRead.resolvedPath === blockedPath && linkedRead.path === input[pathField]
    ? { ...input, [pathField]: linkedRead.resolvedPath }
    : input;
}

const READ_ONLY_CLAUDE_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'NotebookRead',
]);

function isReadOnlyClaudeTool(toolName: string): boolean {
  return READ_ONLY_CLAUDE_TOOLS.has(toolName);
}

function reviewGlobPatternEscapesScope(pattern: string): boolean {
  const value = pattern.trim();
  if (!value) return false;
  if (path.isAbsolute(value) || path.win32.isAbsolute(value)) return true;
  if (/[\\[\]]/.test(value) || value.includes('..')) return true;
  return /(^|[{(,|])(?:\/|[a-zA-Z]:\/)/.test(value);
}

function isReviewNegatedGrepGlob(selector: unknown): boolean {
  if (typeof selector !== 'string') return false;
  const trimmed = selector.trim();
  if (!trimmed.startsWith('!') || trimmed.startsWith('!(') || /\s/.test(trimmed)) return false;
  return !reviewGlobPatternEscapesScope(trimmed.slice(1));
}

function reviewFileSelectorIsAllowed(selector: unknown): selector is string {
  return (
    typeof selector === 'string' &&
    !reviewGlobPatternEscapesScope(selector) &&
    !isReviewSensitiveCredentialSelector(selector)
  );
}

async function resolveReviewReadToolInput(params: {
  toolName: string;
  toolInput: Record<string, unknown> | undefined;
  workingDir: string;
  grants: readonly ReviewReadGrant[];
}): Promise<Record<string, unknown> | null> {
  if (params.toolName === 'Glob') {
    if (!reviewFileSelectorIsAllowed(params.toolInput?.pattern)) return null;
  }
  if (
    params.toolName === 'Grep' &&
    params.toolInput?.glob !== undefined &&
    !isReviewNegatedGrepGlob(params.toolInput.glob) &&
    !reviewFileSelectorIsAllowed(params.toolInput.glob)
  ) {
    return null;
  }
  const keyByTool: Partial<Record<string, string>> = {
    Read: 'file_path',
    Glob: 'path',
    Grep: 'path',
    LS: 'path',
    NotebookRead: 'notebook_path',
  };
  const key = keyByTool[params.toolName];
  if (!key) return null;
  const raw = params.toolInput?.[key];
  const candidate =
    typeof raw === 'string' && raw.trim()
      ? path.resolve(params.workingDir, raw)
      : params.workingDir;
  const resolved = await resolveReviewReadPath(candidate, params.workingDir, params.grants);
  if (!resolved) return null;
  return { ...(params.toolInput ?? {}), [key]: resolved };
}

function isLoopbackEndpoint(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

function clampEffortForClaude(e: Effort): ClaudeSdkEffort {
  if (e === 'minimal') return 'low';
  if (e === 'ultra' || e === 'persistent') return 'max';
  return e;
}

function isUnsupportedClaudeEffortError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  return (
    /effort(?:Level|[ _-]level)/i.test(message) &&
    /\b(?:invalid|unsupported|not supported|unknown|unrecognized)\b/i.test(message)
  );
}

async function applyClaudeEffortFlagSettings(
  q: Query,
  effort: ClaudeSdkEffort,
  maxFallback: Exclude<ClaudeSdkEffort, 'max'>,
): Promise<ClaudeSdkEffort> {
  try {
    await q.applyFlagSettings({ effortLevel: effort } as Settings);
    return effort;
  } catch (error) {
    if (effort !== 'max' || !isUnsupportedClaudeEffortError(error)) throw error;
    await q.applyFlagSettings({ effortLevel: maxFallback } as Settings);
    return maxFallback;
  }
}

function rawMentionText(block: { path: string; kind?: 'file' | 'dir' | 'agent' }): string {
  const suffix = block.kind === 'dir' && !block.path.endsWith('/') ? '/' : '';
  return `@${block.path}${suffix}`;
}

function quotedMentionText(block: { path: string; kind?: 'file' | 'dir' | 'agent' }): string {
  const suffix = block.kind === 'dir' && !block.path.endsWith('/') ? '/' : '';
  return `@"${(block.path + suffix).replace(/"/g, '\\"')}"`;
}

function hasMentionText(existingText: string, block: { path: string; kind?: 'file' | 'dir' | 'agent' }): boolean {
  return existingText.includes(rawMentionText(block)) || existingText.includes(quotedMentionText(block));
}

type ClaudeImageMediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

type ClaudeSdkContentBlock =
  | {
      type: 'image';
      source: {
        type: 'base64';
        media_type: ClaudeImageMediaType;
        data: string;
      };
    }
  | { type: 'text'; text: string };

interface ClaudeInputImageResizer {
  process(absPath: string): Promise<string>;
  validateBuffer(data: Buffer): Promise<boolean | null>;
}

const CLAUDE_INLINE_IMAGE_MAX_ENCODED_BYTES = 5 * 1024 * 1024;

function base64EncodedByteLength(rawByteLength: number): number {
  return Math.ceil(rawByteLength / 3) * 4;
}

function detectClaudeImageMediaType(data: Buffer): ClaudeImageMediaType | null {
  if (
    data.length >= 8
    && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (data.length >= 6) {
    const signature = data.toString('ascii', 0, 6);
    if (signature === 'GIF87a' || signature === 'GIF89a') return 'image/gif';
  }
  if (
    data.length >= 12
    && data.toString('ascii', 0, 4) === 'RIFF'
    && data.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

async function toClaudeImageBlock(
  imagePath: string,
  validateBuffer: (data: Buffer) => Promise<boolean | null>,
): Promise<ClaudeSdkContentBlock | null | 'invalid-image'> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(imagePath, 'r');
    const stat = await handle.stat();
    if (
      !stat.isFile()
      || stat.size <= 0
      || base64EncodedByteLength(stat.size) > CLAUDE_INLINE_IMAGE_MAX_ENCODED_BYTES
    ) {
      return null;
    }
    const data = await handle.readFile();
    if (
      data.length === 0
      || base64EncodedByteLength(data.length) > CLAUDE_INLINE_IMAGE_MAX_ENCODED_BYTES
    ) return null;
    const mediaType = detectClaudeImageMediaType(data);
    const valid = await validateBuffer(data);
    if (valid === false) return 'invalid-image';
    if (valid === null) return null;
    if (!mediaType) return null;
    const encodedData = data.toString('base64');
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: mediaType,
        data: encodedData,
      },
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function toClaudeSdkContent(
  content: UserMessage['content'],
  imageResizer: ClaudeInputImageResizer = getDefaultImageResizer(),
  readImagePathsLocally = true,
  onInvalidImage?: (notice: string) => void,
): Promise<string | ClaudeSdkContentBlock[]> {
  if (typeof content === 'string') return content;

  const textParts = content
    .filter((b) => b.type === 'text')
    .map((b) => b.text);
  const existingText = textParts.join('\n');
  const refs: string[] = [];

  const imageBlockPromises = new Map<
    number,
    Promise<{ block: ClaudeSdkContentBlock | null | 'invalid-image'; finalPath: string }>
  >();
  content.forEach((block, idx) => {
    if (block.type === 'image' && readImagePathsLocally) {
      imageBlockPromises.set(
        idx,
        imageResizer.process(block.path).then(async (finalPath) => {
          return {
            block: await toClaudeImageBlock(
              finalPath,
              (data) => imageResizer.validateBuffer(data),
            ),
            finalPath,
          };
        }),
      );
    }
  });
  const resolvedImages = new Map<
    number,
    { block: ClaudeSdkContentBlock | null | 'invalid-image'; finalPath: string }
  >();
  for (const [idx, promise] of imageBlockPromises) {
    resolvedImages.set(idx, await promise);
  }

  content.forEach((block, idx) => {
    if (block.type !== 'image' && block.type !== 'file' && block.type !== 'mention') return;
    let mentionBlock: { path: string; kind?: 'file' | 'dir' | 'agent' };
    if (block.type === 'mention') {
      mentionBlock = { path: block.path, kind: block.kind };
    } else if (block.type === 'image') {
      const resolvedImage = resolvedImages.get(idx);
      if (resolvedImage?.block === 'invalid-image') {
        const name = JSON.stringify(path.basename(block.path)).replace(/@/g, '\\u0040');
        onInvalidImage?.(`Image ${name} was omitted because its data is invalid. Send a replacement image if needed. Your text was retained.`);
        refs.push(`[Image omitted: ${name} failed image validation. Ask the user for a replacement if needed; do not reopen this image.]`);
        return;
      }
      if (resolvedImage?.block) return;
      mentionBlock = { path: resolvedImage?.finalPath ?? block.path, kind: 'file' as const };
    } else {
      mentionBlock = { path: block.path, kind: 'file' as const };
    }
    if (!hasMentionText(existingText, mentionBlock)) {
      refs.push(quotedMentionText(mentionBlock));
    }
  });

  const prefix = refs.length > 0 ? `${refs.join(' ')} ` : '';
  const hasOmittedImage = [...resolvedImages.values()].some(({ block }) => block === 'invalid-image');
  const managedImageReferences = formatManagedImageReferences(
    content.map((block, idx) => block.type === 'image' && resolvedImages.get(idx)?.block === 'invalid-image'
      ? { ...block, managedUrl: undefined } : block),
  );
  const textBody = managedImageReferences
    ? [...textParts, managedImageReferences].join('\n')
    : textParts.join('\n');
  const text = `${prefix}${textBody}`.trim();
  let imageNumber = 0;
  const imageBlocks = content.flatMap<ClaudeSdkContentBlock>((input, idx) => {
    if (input.type !== 'image') return [];
    imageNumber += 1;
    const block = resolvedImages.get(idx)?.block;
    if (!block || block === 'invalid-image') return [];
    return hasOmittedImage ? [{ type: 'text', text: `[Original image ${imageNumber}]` }, block] : [block];
  });
  if (imageBlocks.length === 0) return text || prefix.trim();
  return text ? [...imageBlocks, { type: 'text', text }] : imageBlocks;
}

function userMessageTextForCapabilityRouting(content: UserMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n');
}

function isUserSettingsMcpScope(scope: unknown): boolean {
  return scope === 'user' || scope === 'project' || scope === 'local';
}

function parseIdleTimeoutMs(raw: string | undefined): number {
  const DEFAULT = 1_800_000;
  if (raw === undefined || raw === '') return DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT;
  return Math.floor(n);
}

const CC_UPSTREAM_IDLE_SLICE_MS = 60_000;

const CC_UPSTREAM_IDLE_SUSPEND_GAP_MS = 30_000;


function mapAnthropicError(err: unknown): OneShotError {
  if (err instanceof APIError) {
    if (err.status === 401 || err.status === 403) {
      return new OneShotError('auth', `Anthropic ${err.status}: ${err.message}`);
    }
    if (err.status === 408 || err.status === 504) {
      return new OneShotError('timeout', `Anthropic ${err.status}: ${err.message}`);
    }
    return new OneShotError('network', `Anthropic ${err.status}: ${err.message}`);
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    msg.includes('fetch') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('ENOTFOUND') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('network')
  ) {
    return new OneShotError('network', msg);
  }
  return new OneShotError('malformed', msg);
}

function isInvalidCompactPreservedSegmentForkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('invalid compact preservedSegment reference');
}

const WAKE_BACKGROUND_TASK_TYPES: ReadonlySet<string> = new Set(['local_agent', 'local_workflow']);
export const WAKE_CONTRACT_GRACE_MS = 60_000;

const CLAUDE_EFFORTS: EffortDescriptor[] = [
  { id: 'low',    displayName: 'Low',        description: 'Most efficient, with lower token use' },
  { id: 'medium', displayName: 'Medium',     description: 'Balanced capability and token use' },
  { id: 'high',   displayName: 'High',       description: 'High capability for complex work' },
  { id: 'xhigh',  displayName: 'Extra High', description: 'Extended capability for long-horizon work' },
  { id: 'max',    displayName: 'Maximum',   description: 'Maximum capability with unconstrained token use' },
];

let supportedModelsListener: ((models: unknown[]) => void) | null = null;

const SUPPORTED_MODELS_PROBE_TIMEOUT_MS = 30_000;

export function setClaudeSupportedModelsListener(
  listener: ((models: unknown[]) => void) | null,
): void {
  supportedModelsListener = listener;
}

let rateLimitInfoListener: ((info: unknown, account?: NativeSubscriptionAccount, longLivedTokenVersion?: string | null) => void) | null = null;

export function setClaudeRateLimitInfoListener(
  listener: ((info: unknown, account?: NativeSubscriptionAccount, longLivedTokenVersion?: string | null) => void) | null,
): void {
  rateLimitInfoListener = listener;
}

function notifyRateLimitInfo(
  rawMsg: unknown,
  account?: NativeSubscriptionAccount,
  longLivedTokenVersion: string | null = null,
): void {
  if (!rateLimitInfoListener) return;
  const info = (rawMsg as { rate_limit_info?: unknown } | null)?.rate_limit_info;
  if (!info || typeof info !== 'object') return;
  try {
    rateLimitInfoListener(info, account, longLivedTokenVersion);
  } catch {
  }
}

function notifySupportedModels(q: Query): void {
  if (!supportedModelsListener) return;
  const fn = (q as { supportedModels?: () => Promise<unknown[]> }).supportedModels;
  if (typeof fn !== 'function') return;
  void fn.call(q).then(
    (models) => {
      try {
        if (Array.isArray(models)) supportedModelsListener?.(models);
      } catch {
      }
    },
    () => {
    },
  );
}

const CLAUDE_PERMISSION_MODES: PermissionModeDescriptor[] = [
  { id: 'ask',               displayName: 'Ask permissions',     description: 'Always ask before making changes' },
  { id: 'acceptEdits',       displayName: 'Auto accept edits',   description: 'Automatically accept all file edits' },
  { id: 'auto',              displayName: 'Auto',                description: 'Auto-approve safe in-workspace actions; ask before out-of-workspace or risky ones' },
  { id: 'bypassPermissions', displayName: 'Bypass permissions',  description: 'Accepts all permissions' },
];

const CAPABILITIES: Capabilities = {
  switchModel: { supported: true },
  availableModels: [],
  hasFastMode: true,
  effort: { supported: true },
  effortLevels: CLAUDE_EFFORTS,
  reasoningDisplay: ['off', 'summarized', 'full'],
  permissionModes: CLAUDE_PERMISSION_MODES,
  setPermissionModeMidSession: { supported: true },
  turnPermissionPolicy: {
    supported: { supported: true },
    unsupportedPermissionModes: ['acceptEdits', 'bypassPermissions'],
  },
  planMode: { supported: true },
  multimodal: {
    text: { supported: true },
    image: { supported: true },
    file: { supported: true },
  },
  fork: { supported: true },
  rewind: { supported: true },
  abort: { supported: true },
  sameTurnSteer: { supported: true },
  memory: {
    supported: { supported: true },
    displayName: 'Auto Memory',
    description: '自动从对话中沉淀长期记忆并在后续对话中召回 (后台 auto-dream 一并联动)',
    stage: 'stable',
    defaultEnabled: true,
    resettable: true,
    setEnabledMidSession: {
      supported: false,
      reason: 'not-implemented',
      message: 'setMemory 影响下次 startSession; 当前 live session 需 close 重起才生效',
    },
  },
  extraDirs: { supported: true },
  writableDirs: { supported: true },
};

const ORCA_COLLAB_PROMPT_MARKER = 'use start_team on cindy_orca';
const ORCA_WORKER_DISCOVERY_PROMPT =
  'When a Lead message ends with "(Queue note: ...)" and you need to read those queued Lead messages now, the cindy_orca tool steer_queued_message is not directly declared: call cindy_orca list_tools({name:"steer_queued_message"}) once for its schema, then call cindy_orca call_tool({name:"steer_queued_message", args:{queued_message_id}}). Use it only for queued Lead messages in your own queue; keep sending reports and questions to the Lead with orca_worker_bridge send_to_lead.';

export class ClaudeCodeAgent extends BaseAgent {
  readonly kind = 'claude-code' as const;
  readonly capabilities: Capabilities;
  private readonly checkoutProcessExits = new WeakMap<NonNullable<StartSessionOptions['imProjectQuery']>, Set<Promise<void>>>();

  constructor(deps: AgentDeps) {
    super(deps);
    this.capabilities = this.buildCapabilities(CAPABILITIES);
  }

  private routeEffortsForModel(model: string, providerId?: string | null): readonly Effort[] | null {
    if (this.deps.resolveModelEfforts) return this.deps.resolveModelEfforts(providerId, model);
    return this.capabilities.availableModels.find((m) => m.id === model)?.efforts ?? null;
  }

  private sdkEffortForModel(
    model: string,
    effort: Effort,
    providerId?: string | null,
  ): ClaudeSdkEffort | undefined {
    const descriptor = this.capabilities.availableModels.find((m) => m.id === model);
    const hasRouteResolver = Boolean(this.deps.resolveModelEfforts);
    const routeEfforts = this.routeEffortsForModel(model, providerId);
    const efforts = hasRouteResolver ? routeEfforts : descriptor?.efforts;
    const routeEffortsUnknown = hasRouteResolver && routeEfforts === null;
    if (!routeEffortsUnknown && (hasRouteResolver || descriptor?.effortsUnknown !== true) && efforts?.length === 0) {
      return undefined;
    }
    return clampEffortForClaude((clampEffortToSupported(effort, routeEffortsUnknown ? undefined : efforts ?? undefined) as Effort | undefined) ?? effort);
  }

  private sdkMaxEffortFallbackForModel(
    model: string,
    providerId?: string | null,
  ): Exclude<ClaudeSdkEffort, 'max'> {
    const efforts = this.routeEffortsForModel(model, providerId);
    if (!efforts) return 'xhigh';
    const supported = new Set(efforts.map(clampEffortForClaude));
    for (const candidate of ['xhigh', 'high', 'medium', 'low'] as const) {
      if (supported.has(candidate)) return candidate;
    }
    return 'high';
  }

  private sdkModelFor(model: string): string {
    const descriptor = this.capabilities.availableModels.find((m) => m.id === model);
    return toSdkModelString(model, this.catalogModelCapacity(descriptor));
  }

  private catalogModelCapacity(descriptor: ModelDescriptor | undefined): number | undefined {
    const contextWindow =
      descriptor && Number.isFinite(descriptor.contextWindow) && descriptor.contextWindow > 0
        ? descriptor.contextWindow
        : 0;
    const contextWindowMax =
      descriptor && Number.isFinite(descriptor.contextWindowMax) && (descriptor.contextWindowMax ?? 0) > 0
        ? descriptor.contextWindowMax!
        : 0;
    const capacity = Math.max(contextWindow, contextWindowMax);
    return capacity > 0 ? capacity : undefined;
  }

  private async refreshSubscriptionTokenInPlace(env: Record<string, string>): Promise<string | null> {
    try {
      const fresh = env.CINDY_CLAUDE_ACCOUNT_PROVIDER_ID
        ? await this.deps.auth.getFreshSubscriptionToken!(env.CLAUDE_CODE_OAUTH_TOKEN, env.CINDY_CLAUDE_ACCOUNT_PROVIDER_ID)
        : await this.deps.auth.getFreshSubscriptionToken!(env.CLAUDE_CODE_OAUTH_TOKEN);
      if (fresh) env.CLAUDE_CODE_OAUTH_TOKEN = fresh;
      return fresh ?? null;
    } catch (e) {
      this.deps.logger
        .child('claude-code/oauth-refresh')
        .warn('subscription token refresh failed; returning null (cc will surface auth error)', {
          error: e instanceof Error ? e.message : String(e),
        });
      return null;
    }
  }

  override listAgentCommands(): AgentBuiltinCommand[] {
    return CLAUDE_CODE_AGENT_COMMANDS;
  }

  override async refreshLocalModels(options?: RefreshLocalModelsOptions): Promise<boolean> {
    const nativeSubscriptionAccount = options?.[NATIVE_SUBSCRIPTION_ACCOUNT];
    assertModelRefreshCurrent(options);
    nativeSubscriptionAccount?.assertCurrent();
    const deliver = options?.onSupportedModels ?? supportedModelsListener;
    if (!deliver) return false;
    const log = this.deps.logger.child('claude-code/supportedModels');
    let probeDir: string | null = null;
    let q: Query | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abortController = new AbortController();
    const cancel = () => abortController.abort(options?.signal?.reason);
    options?.signal?.addEventListener('abort', cancel, { once: true });
    const idleInput = createAsyncQueue<never>();
    try {
      const authState = await this.deps.auth.getState({ credentialMode: 'oauth-bearer', nativeSubscriptionAccount });
      assertModelRefreshCurrent(options);
      if (!authState.authenticated) return false;
      probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-claude-models-'));
      assertModelRefreshCurrent(options);
      const override = await findWorkspaceSettingsOverride(probeDir);
      if (override) {
        log.warn('probe skipped', { reason: workspaceSettingsOverrideMessage(override) });
        return false;
      }
      assertModelRefreshCurrent(options);
      const env = await buildClaudeEnv(this.deps.auth, this.deps.runtimeConfig, {
        credentialMode: 'oauth-bearer',
        nativeSubscriptionAccount,
        nativeCliAuth: true,
        subagentModel: null,
      });
      const probeTokenFile = claudeLongLivedTokenFile(env.CLAUDE_CONFIG_DIR);
      assertModelRefreshCurrent(options);
      q = sdkQuery({
        prompt: idleInput as unknown as Parameters<typeof sdkQuery>[0]['prompt'],
        options: {
          abortController,
          cwd: probeDir,
          pathToClaudeCodeExecutable: this.deps.binaryPath,
          env,
          ...(probeTokenFile
            ? { spawnClaudeCodeProcess: (spawnOptions) => spawnObservedClaudeProcess({ spawnOptions, oauthTokenFile: probeTokenFile }) }
            : {}),
        },
      });
      const query = q;
      const models = await Promise.race([
        query.supportedModels(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Request timed out: supportedModels probe')),
            SUPPORTED_MODELS_PROBE_TIMEOUT_MS,
          );
        }),
      ]);
      assertModelRefreshCurrent(options);
      if (!Array.isArray(models)) return false;
      deliver(models);
      return true;
    } catch (error) {
      log.warn('probe failed', { error: String(error) });
      if (options?.throwOnError) throw error;
      return false;
    } finally {
      options?.signal?.removeEventListener('abort', cancel);
      if (timer) clearTimeout(timer);
      idleInput.end();
      try {
        q?.close();
      } catch {
      }
      abortController.abort();
      if (probeDir) await fs.rm(probeDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async managedSkillCommands(
    nativeNames: readonly string[] = [],
    preloadedManaged?: Awaited<ReturnType<NonNullable<AgentDeps['getManagedSkills']>>>,
  ) {
    const managed = preloadedManaged ?? await this.deps.getManagedSkills?.() ?? [];
    const counts = new Map<string, number>();
    for (const name of [...nativeNames, ...managed.map((skill) => skill.name)]) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return managed.map(({ claudeCommandName, ...skill }) => ({
      ...skill,
      name: (counts.get(skill.name) ?? 0) > 1 ? claudeCommandName : skill.name,
      runtimeCommandName: claudeCommandName,
    }));
  }

  override async listAgentSkills(opts: ListAgentSkillsOptions): Promise<ListAgentSkillsResult> {
    if (opts.remoteHostId) {
      const fileOps = this.deps.getRemoteAgentFileOps?.(opts.remoteHostId);
      if (!fileOps) throw new Error('Claude Code remote Skill discovery requires remote file operations');
      return scanRemoteClaudeSkills({ fileOps, workingDir: opts.workingDir });
    }
    const [raw, managed] = await Promise.all([
      scanClaudeSlashCommands(opts.workingDir),
      this.deps.getManagedSkills?.(),
    ]);
    return {
      skills: [...await this.managedSkillCommands(raw.map((item) => item.name), managed), ...raw.map((c) => ({
        kind: 'agent-skill' as const,
        name: c.name,
        description: c.description,
        source: c.source,
        path: c.path,
        scope: c.scope,
        enabled: c.enabled,
      }))],
    };
  }

  override async listRuntimeSkills(opts: ListRuntimeSkillsOptions): Promise<ListAgentSkillsResult> {
    if (opts.remoteHostId) return this.listAgentSkills(opts);
    if (!opts.workingDir) return { skills: [] };
    let result: Awaited<ReturnType<typeof scanClaudeRuntimeSkills>>;
    try {
      result = await scanClaudeRuntimeSkills(opts.workingDir, opts.runtimeConfigDir, {
        bypassCache: true,
      });
    } catch (error) {
      return {
        skills: [],
        errors: [{
          path: opts.workingDir,
          message: error instanceof Error ? error.message : String(error),
        }],
      };
    }
    return {
      skills: [...await this.managedSkillCommands(result.items.map((item) => item.name)), ...result.items.map((item) => ({
        kind: 'agent-skill' as const,
        name: item.name,
        description: item.description,
        source: item.kind === 'skill' ? 'skill' as const : 'user' as const,
        path: item.mdPath,
        scope: item.scope === 'project' ? 'project' as const : 'global' as const,
        enabled: true,
      }))],
      ...(result.errors.length > 0 ? { errors: result.errors } : {}),
    };
  }

  async scanAtResources(opts: ScanAtResourcesOptions): Promise<ScanAtResourcesResult> {
    return scanClaudeAtResources(opts.workingDir, opts.cap, opts.query, opts.signal);
  }

  async listCustomizations(opts: ListCustomizationsOptions): Promise<ListCustomizationsResult> {
    const result = await (this.deps.scanLocalCustomizations
      ? this.deps.scanLocalCustomizations('claude-code', opts)
      : scanClaudeCustomizations(opts));
    if (!opts.kinds || opts.kinds.includes('skill')) {
      result.items.push(...(await this.deps.getManagedSkills?.() ?? []).filter((skill) => skill.path).map((skill) => ({
        engine: 'claude-code' as const, kind: 'skill', scope: 'user', name: skill.name,
        description: skill.description, absolutePath: path.dirname(skill.path!), mdPath: skill.path,
        enabled: skill.enabled,
      })));
    }
    return result;
  }

  async oneShot(prompt: string, opts?: OneShotOptions): Promise<string> {
    const log = this.deps.logger.child('claude-code/oneShot');
    const model = opts?.model ?? 'claude-haiku-4-5';
    const maxTokens = opts?.maxTokens ?? 100;
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const instructions = [opts?.systemPrompt, opts?.responseInstructions]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('\n');

    const authState = await this.deps.auth.getState();
    if (!authState.authenticated) {
      throw new AgentNotAuthenticatedError(
        'claude-code',
        `claude-code not authenticated: ${authState.errorReason ?? 'no_key'}`,
      );
    }
    let apiKey: string | undefined;
    let baseURL = this.deps.runtimeConfig.endpoint;
    const oneShotAuth = this.deps.auth.getOneShotAuth
      ? await this.deps.auth.getOneShotAuth()
      : null;
    if (oneShotAuth?.apiKey) {
      apiKey = oneShotAuth.apiKey;
      if (oneShotAuth.baseURL) baseURL = oneShotAuth.baseURL;
    } else {
      const authEnv = await this.deps.auth.getAuthEnv();
      apiKey = authEnv.ANTHROPIC_API_KEY;
    }
    if (!apiKey) {
      throw new OneShotError('auth', 'no API key available for oneShot (getOneShotAuth / getAuthEnv both empty)');
    }

    let timedOut = false;
    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, timeoutMs);
    const onExternalAbort = () => timeoutController.abort();
    opts?.signal?.addEventListener('abort', onExternalAbort);

    const startedAt = Date.now();
    try {
      const client = new Anthropic({
        apiKey,
        baseURL,
        maxRetries: 0,
      });

      if (opts?.beforeDispatch && !(await opts.beforeDispatch())) {
        throw new OneShotError('network', 'Claude oneShot dispatch guard rejected');
      }

      const resp = await client.messages.create(
        {
          model,
          max_tokens: maxTokens,
          ...(instructions ? { system: instructions } : {}),
          messages: [{ role: 'user', content: prompt }],
        },
        { signal: timeoutController.signal },
      );

      try {
      await opts?.onUsage?.({
        model: resp.model ?? model,
        inputTokens: resp.usage?.input_tokens,
        outputTokens: resp.usage?.output_tokens,
        cacheReadTokens: resp.usage?.cache_read_input_tokens ?? undefined,
        cacheCreateTokens: resp.usage?.cache_creation_input_tokens ?? undefined,
      });
      } catch { log.warn('oneShot usage observer failed'); }

      const text = resp.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('')
        .trim();

      log.info('oneShot done', {
        model,
        elapsedMs: Date.now() - startedAt,
        inputTokens: resp.usage?.input_tokens,
        outputTokens: resp.usage?.output_tokens,
        chars: text.length,
      });

      if (!text) {
        throw new OneShotError('malformed', 'Empty response from model');
      }
      return text;
    } catch (err) {
      log.error('oneShot failed', {
        model,
        elapsedMs: Date.now() - startedAt,
        timedOut,
        externalAborted: opts?.signal?.aborted ?? false,
        error: String(err),
      });
      if (err instanceof OneShotError) throw err;
      if (timedOut) {
        throw new OneShotError('timeout', `oneShot timed out after ${timeoutMs}ms`);
      }
      if (opts?.signal?.aborted) throw err;
      throw mapAnthropicError(err);
    } finally {
      clearTimeout(timeoutId);
      opts?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async startSession(opts: StartSessionOptions): Promise<AgentSessionHandle> {
    let runtimeStartAttempted = false;
    try {
      return await this.startSessionInternal(opts, () => { runtimeStartAttempted = true; });
    } catch (error) {
      if (!runtimeStartAttempted
        && !(error instanceof AgentNotAuthenticatedError)
        && !(error instanceof AgentStartupCleanupPendingError)
        && !(error instanceof AgentStartupStoppedError)) {
        throw new AgentStartupStoppedError(error);
      }
      throw error;
    }
  }

  private async startSessionInternal(
    opts: StartSessionOptions,
    onRuntimeStartAttempted: () => void,
  ): Promise<AgentSessionHandle> {
    const sid = opts.sessionId ?? '';
    const log = this.deps.logger.child(sid ? `s:${sid}/claude-code` : 'claude-code');
    const reviewMode = opts.reviewMode === true;
    const readOnlyTools = opts.readOnlyTools === true;
    const hardReadOnly = reviewMode || readOnlyTools;
    const capabilityRouting = opts.remoteHostId
      ? withoutUserMcpRoutes(this.deps.capabilityRouting)
      : this.deps.capabilityRouting;
    if (reviewMode && opts.remoteHostId) {
      throw new Error('Cindy Review currently supports local Claude Code sessions only');
    }
    const hosted = opts.deviceHosted && !opts.remoteHostId && !reviewMode ? opts.deviceHosted : undefined;
    const guestProvider = hosted?.guest ? hosted.guestProvider : undefined;
    if (hosted?.guest && !guestProvider) {
      throw new Error('[REMOTE_AGENT_UNSUPPORTED] shared users need a provider boundary on this computer');
    }
    if (guestProvider && guestProvider.providerId !== opts.providerId) {
      throw new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] this provider is not allowed for remote use on this computer');
    }
    let reviewReadGrants: Awaited<ReturnType<typeof buildReviewReadGrants>> = [];
    if (hardReadOnly) {
      try {
        reviewReadGrants = await buildReviewReadGrants(
          opts.workingDir,
          reviewMode ? (opts.reviewReadPaths ?? []) : (opts.extraDirs ?? []),
        );
      } catch (error) {
        throw new AgentStartupStoppedError(error);
      }
    }
    const ccDebugFile = process.env.XDT_CC_DEBUG_NET === '1'
      ? (this.deps.resolveCcDebugFile?.(opts.sessionId) ?? process.env.XDT_CC_DEBUG_FILE)
      : undefined;

    const remoteRoute =
      opts.remoteHostId && this.deps.resolveRemoteClaudeRoute
        ? await this.deps.resolveRemoteClaudeRoute({
            sessionId: opts.sessionId,
            providerId: opts.providerId,
            model: opts.model,
          })
        : null;
    const credentialMode =
      opts.remoteHostId && !remoteRoute
        ? 'gateway-key'
        : resolveAgentCredentialMode({
            agentKind: 'claude-code',
            providerId: opts.providerId,
            model: opts.model,
          });
    const authOptions = credentialMode
      ? {
          credentialMode,
          ...(credentialMode !== 'gateway-key' && opts.providerId ? { providerId: opts.providerId } : {}),
        }
      : { model: opts.model };
    const nativeSubscriptionAccount = opts[NATIVE_SUBSCRIPTION_ACCOUNT];
    nativeSubscriptionAccount?.assertCurrent();
    const preResolvedLocalEndpoint = !opts.remoteHostId && credentialMode === 'provider-oauth'
      ? await this.deps.runtimeConfig.resolveLocalEndpoint?.()
      : undefined;
    const authState = await this.deps.auth.getState({ ...authOptions, nativeSubscriptionAccount });
    if (!authState.authenticated) {
      throw new AgentNotAuthenticatedError(
        'claude-code',
        `claude-code not authenticated: ${authState.errorReason ?? 'no_key'}`,
      );
    }
    const effectiveCredentialMode = resolveEffectiveCredentialModeFromAuthSource(
      credentialMode,
      authState.authSource,
    );
    const nativeCliAuth = !opts.remoteHostId && effectiveCredentialMode === 'oauth-bearer';
    const guestAccountHome = nativeCliAuth && hosted?.guest ? hosted.guestHome : undefined;
    if (nativeCliAuth && hosted?.guest && !guestAccountHome) {
      throw new Error('[REMOTE_AGENT_UNSUPPORTED] Cannot start Claude for a shared user without its own home on this computer.');
    }
    if (nativeCliAuth) {
      const override = await findWorkspaceSettingsOverride(opts.workingDir);
      if (override) throw new Error(workspaceSettingsOverrideMessage(override));
    }

    const sdkModelFor = (model: string): string => this.sdkModelFor(model);
    const resolveRemoteClaudeRoute = this.deps.resolveRemoteClaudeRoute?.bind(this.deps);
    const getAuthEnv = this.deps.auth.getAuthEnv.bind(this.deps.auth);
    const sdkModel = sdkModelFor(opts.model);
    const initialSdkEffort = this.sdkEffortForModel(opts.model, opts.effort ?? 'high', opts.providerId);
    let mutableContextWindowBudget: number | null = opts.contextWindowBudget ?? null;
    const contextProviderFor = (provider: string | null | undefined) =>
      (provider ?? null) === (opts.providerId ?? null)
        ? nativeSubscriptionAccount?.contextProviderId ?? provider : provider;
    const initialContextProvider = contextProviderFor(opts.providerId);
    const binaryPath = opts.remoteHostId ? undefined : this.deps.binaryPath;
    const providerRoutedModels = this.capabilities.availableModels.filter((model) =>
      isProviderRoutedModel(model.id),
    );
    const sessionRouteWindowEntry = ((): {
      id: string;
      contextWindow: number;
      mirrorOneMillionSuffix: false;
    } | null => {
      if (!initialContextProvider) return null;
      if (!opts.model.startsWith('claude-')) return null;
      const verified = this.deps.resolveVerifiedContextWindow?.(initialContextProvider, opts.model);
      if (typeof verified !== 'number' || verified <= 0) return null;
      return {
        id: sdkModelFor(opts.model),
        contextWindow: verified,
        mirrorOneMillionSuffix: false,
      };
    })();
    const resolveSubagentModelCapacity = (model: string): number | undefined => {
      const exact = model.trim();
      const normalized = normalizeClaudeSubagentModel(exact);
      try {
        const resolveVerified = this.deps.resolveVerifiedContextWindow;
        const verified = resolveVerified?.(initialContextProvider ?? null, exact, Number.MAX_SAFE_INTEGER)
          ?? (exact === normalized ? null : resolveVerified?.(initialContextProvider ?? null, normalized, Number.MAX_SAFE_INTEGER));
        if (typeof verified === 'number' && Number.isFinite(verified) && verified > 0) return verified;
      } catch {
      }
      const models = this.capabilities.availableModels;
      return this.catalogModelCapacity(models.find((item) => item.id === exact)
        ?? models.find((item) => normalizeClaudeSubagentModel(item.id) === normalized));
    };
    const configuredWindows = [...new Set([...this.capabilities.availableModels.map((model) => model.id), opts.model])]
      .flatMap((model) => {
        const limit = model === opts.model && mutableContextWindowBudget !== null
          ? mutableContextWindowBudget
          : this.deps.resolveModelContextLimit?.(initialContextProvider, model);
        return typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0
          ? [{
            id: model === opts.model ? sdkModel : toSdkModelString(model, resolveSubagentModelCapacity(model)),
            contextWindow: limit,
            mirrorOneMillionSuffix: false as const,
          }]
          : [];
      });
    const modelContextWindows = [...new Map([
      ...providerRoutedModels,
      ...(sessionRouteWindowEntry ? [sessionRouteWindowEntry] : []),
      ...configuredWindows,
    ].map((entry) => [entry.id, entry])).values()];
    const smallFastModel = opts.model.includes('/') || guestProvider ? sdkModel : undefined;
    const makerMemoryFlag = reviewMode
      ? false
      : opts.makerMemoryEnabled ?? this.deps.runtimeConfig.makerMemoryEnabled ?? false;
    const makerMemory = this.deps.makerMemory;
    const makerMemoryEnabled = makerMemoryFlag === true && !!makerMemory;
    const [companionEnvironmentResult, envResult, memoryResult] = await Promise.allSettled([
      Promise.resolve().then(() =>
        opts.botRuntimeProfile && !opts.remoteHostId && opts.sessionId
          ? this.deps.resolveSessionEnvironment?.(opts.sessionId)
          : undefined,
      ),
      Promise.resolve().then(() =>
        buildClaudeEnv(this.deps.auth, this.deps.runtimeConfig, {
          nativeSubscriptionAccount,
          credentialMode,
          nativeCliAuth,
          mode: opts.remoteHostId ? 'remote' : 'local',
          authModel: opts.model,
          sessionProviderId: opts.providerId ?? null,
          activeModel: sdkModel,
          modelContextWindows,
          smallFastModel,
          subagentModel: null,
          preResolvedLocalEndpoint,
        }),
      ),
      Promise.resolve().then(async () => {
        const scopeKey = makerMemoryEnabled
          ? (opts.makerMemoryScopeKey ?? (await resolveMemoryScopeKey(opts.workingDir, opts.remoteHostId)))
          : (opts.makerMemoryScopeKey ?? opts.workingDir);
        let rules = '';
        let index = '';
        if (makerMemoryEnabled && makerMemory) {
          try {
            const memoryContext = await loadMemoryContext({
              manager: makerMemory,
              scopeKey,
              hosted: !!hosted,
              snapshot: opts.makerMemoryIndexSnapshot,
              projectDirectory: opts.makerMemoryProjectDir,
            });
            rules = memoryContext.rules;
            index = memoryContext.index;
            log.debug('maker memory loaded for session', {
              rulesBytes: rules.length,
              indexBytes: index.length,
            });
          } catch (e) {
            log.warn('maker memory load failed at session start (skipping injection)', {
              error: String(e),
            });
          }
        }
        return { scopeKey, rules, index };
      }),
    ]);
    if (companionEnvironmentResult.status === 'rejected') throw companionEnvironmentResult.reason;
    if (envResult.status === 'rejected') throw envResult.reason;
    if (memoryResult.status === 'rejected') throw memoryResult.reason;
    const companionEnvironment = companionEnvironmentResult.value;
    const env = envResult.value;
    const memoryScopeKey = memoryResult.value.scopeKey;
    let makerMemoryRules = memoryResult.value.rules;
    let makerMemoryIndex = memoryResult.value.index;

    const hostedClaudeConfigDirs: string[] = [];
    const hostedShadowCwds: string[] = [];
    const recordHostedClaudeConfigDir = (dir: string): void => {
      const trimmed = dir.trim();
      if (!trimmed || !path.isAbsolute(trimmed)) return;
      const resolved = path.resolve(trimmed);
      if (!hostedClaudeConfigDirs.includes(resolved)) hostedClaudeConfigDirs.push(resolved);
      hosted?.onClaudeConfigDir?.(resolved);
    };
    const rawHostedConfigDir = hosted
      ? (env.CLAUDE_CONFIG_DIR?.trim()
          || process.env.CLAUDE_CONFIG_DIR?.trim()
          || path.join(os.homedir(), '.claude'))
      : undefined;
    if (rawHostedConfigDir) recordHostedClaudeConfigDir(rawHostedConfigDir);
    const resolvedHostedShadow = hosted ? path.resolve(opts.workingDir) : undefined;
    if (resolvedHostedShadow) hostedShadowCwds.push(resolvedHostedShadow);

    const configuredSubagentDefault = guestProvider
      ? undefined
      : (this.deps.runtimeConfig.subagentModelForRoute
        ? this.deps.runtimeConfig.subagentModelForRoute(
            opts.providerId ?? null,
            nativeCliAuth ? 'oauth-bearer' : credentialMode,
          )
        : this.deps.runtimeConfig.subagentModel
      )?.trim() || undefined;
    let subagentDefault: ResolveSubagentModelDefaultResult = {
      envSubagentModel: configuredSubagentDefault,
      diagnostics: [],
    };
    const controllerManagedSkills = reviewMode ? undefined : hosted?.controllerManagedSkills;
    const canLoadLocalManagedSkills = !opts.remoteHostId
      && !reviewMode
      && !hosted?.guest
      && !controllerManagedSkills
      && !opts[LOCAL_AGENT_CLIENT]?.hostToolsOnly
      && Boolean(this.deps.getManagedSkills);

    const [hostedPathsResult, subagentDiscoveryResult, disabledSkillsResult, initialManagedSkillsSettled] =
      await Promise.allSettled([
        Promise.resolve().then(async () => {
          if (!rawHostedConfigDir || !resolvedHostedShadow) return null;
          const [realConfigDir, realShadow] = await Promise.all([
            normalizedExistingPath(path.resolve(rawHostedConfigDir)),
            normalizedExistingPath(resolvedHostedShadow),
          ]);
          return { realConfigDir, realShadow };
        }),
        Promise.resolve().then(async () => {
          if (opts.remoteHostId || guestProvider) return null;
          try {
            return await discoverSubagentDefinitions({
              workingDir: opts.workingDir,
              env,
            });
          } catch (e) {
            log.warn('discover subagent definitions failed; falling back to env override', {
              error: e instanceof Error ? e.message : String(e),
            });
            return null;
          }
        }),
        Promise.resolve().then(async () => {
          const launchDisabledSkillPaths = opts.remoteHostId || reviewMode || hosted?.guest
            ? []
            : [...(await this.deps.getDisabledSkillPaths?.() ?? [])];
          const managedDisabledSkillLaunch = snapshotDisabledSkillLaunch(launchDisabledSkillPaths);
          const disabledSkillPaths = isolatedBotProfile(opts.botRuntimeProfile) ? [] : launchDisabledSkillPaths;
          const disabledSkillLaunch = snapshotDisabledSkillLaunch(disabledSkillPaths);
          const disabledSkillOverrides = disabledSkillPaths.length > 0
            ? claudeDisabledSkillOverrides(
                (await scanClaudeRuntimeSkills(opts.workingDir, env.CLAUDE_CONFIG_DIR)).items,
                currentDisabledSkillLaunchPaths(disabledSkillLaunch),
              )
            : {};
          return {
            managedDisabledSkillLaunch,
            disabledSkillLaunch,
            disabledSkillSnapshot: disabledSkillLaunch.identities,
            disabledSkillOverrides,
          };
        }),
        Promise.resolve().then(() =>
          canLoadLocalManagedSkills && this.deps.getManagedSkills
            ? this.deps.getManagedSkills()
            : [],
        ),
      ]);
    if (hostedPathsResult.status === 'rejected') throw hostedPathsResult.reason;
    if (subagentDiscoveryResult.status === 'rejected') throw subagentDiscoveryResult.reason;
    if (disabledSkillsResult.status === 'rejected') throw disabledSkillsResult.reason;
    if (hostedPathsResult.value) {
      const { realConfigDir, realShadow } = hostedPathsResult.value;
      if (!hostedClaudeConfigDirs.includes(realConfigDir)) hostedClaudeConfigDirs.push(realConfigDir);
      if (resolvedHostedShadow && realShadow !== resolvedHostedShadow) hostedShadowCwds.push(realShadow);
    }
    if (subagentDiscoveryResult.value) {
      subagentDefault = resolveSubagentModelDefault({
        configuredDefault: configuredSubagentDefault,
        discovered: subagentDiscoveryResult.value,
        availableModelIds: this.capabilities.availableModels.map((m) => m.id),
      });
      for (const d of subagentDefault.diagnostics) {
        log.warn('subagent model diagnostic', { ...d });
      }
      reportSubagentModelDiagnostics(
        this.deps.runtimeConfig.onSubagentModelDiagnostics,
        subagentDefault.diagnostics,
      );
    }
    const {
      managedDisabledSkillLaunch,
      disabledSkillLaunch,
      disabledSkillSnapshot,
      disabledSkillOverrides,
    } = disabledSkillsResult.value;
    let prefetchedInitialManagedSkills:
      | PromiseSettledResult<Awaited<ReturnType<NonNullable<AgentDeps['getManagedSkills']>>>>
      | undefined = canLoadLocalManagedSkills ? initialManagedSkillsSettled : undefined;
    const resolveSubagentModelAccess = this.deps.resolveClaudeSubagentModelAccess
      ? (model: string) => this.deps.resolveClaudeSubagentModelAccess!({
          providerId: opts.providerId ?? null,
          parentModel: opts.model,
          credentialMode: effectiveCredentialMode,
          model,
        })
      : undefined;
    const wireSubagentDefault = subagentDefault.envSubagentModel
      ? claudeSubagentModelWithContextWindow(
        subagentDefault.envSubagentModel,
        resolveSubagentModelCapacity(subagentDefault.envSubagentModel),
      )
      : null;
    applySubagentModelEnv(env, wireSubagentDefault);
    const guestRouteHeader = guestProvider && !nativeCliAuth
      ? `${DEVICE_HOSTED_GUEST_ROUTE_HEADER}: ${guestProvider.routeToken}`
      : undefined;
    if (guestProvider) env.ANTHROPIC_SMALL_FAST_MODEL = sdkModel;
    if (hosted && !env.MCP_TIMEOUT) env.MCP_TIMEOUT = String(DEVICE_HOSTED_MCP_TIMEOUT_MS);
    if (!opts.remoteHostId && !hosted && !reviewMode && opts.sessionId) {
      Object.assign(env, this.deps.runtimeConfig.taskShellEnv?.({ sessionId: opts.sessionId }));
    }
    if (!opts.remoteHostId) {
      applyMacOsPkillGuardEnv(env, { mode: 'path-only' });
    }
    if (guestRouteHeader) {
      env.ANTHROPIC_CUSTOM_HEADERS = env.ANTHROPIC_CUSTOM_HEADERS
        ? `${env.ANTHROPIC_CUSTOM_HEADERS}\n${guestRouteHeader}`
        : guestRouteHeader;
    }
    const remoteEnv = opts.remoteHostId
      ? await buildClaudeEnv(this.deps.auth, this.deps.runtimeConfig, {
          credentialMode,
          sessionProviderId: opts.providerId ?? null,
          mode: 'remote',
          activeModel: sdkModel,
          modelContextWindows,
          smallFastModel,
          subagentModel: wireSubagentDefault,
        })
      : null;
    if (remoteEnv && remoteRoute) {
      for (const key of REMOTE_ROUTE_OVERRIDE_ENV_KEYS) delete remoteEnv[key];
      Object.assign(remoteEnv, remoteRoute.env);
      remoteEnv.ANTHROPIC_BASE_URL = remoteRoute.endpoint;
      applyClaudeEntrypoint(remoteEnv);
    }
    if (remoteEnv) {
      log.info('remote claude route decision', {
        remoteHostId: opts.remoteHostId,
        providerId: opts.providerId?.trim() || null,
        routeMaterialized: remoteRoute !== null,
        credentialMode: credentialMode ?? null,
        endpointHost: hostOfUrl(remoteEnv.ANTHROPIC_BASE_URL),
        oauthRefreshWired: Boolean(
          remoteEnv.CLAUDE_CODE_OAUTH_TOKEN && this.deps.auth.getFreshSubscriptionToken,
        ),
      });
    }
    const hostSystemPrompt = isolatedBotProfile(opts.botRuntimeProfile)
      ? undefined
      : this.deps.runtimeConfig.systemPrompt;
    const imQuery = readOnlyTools && !reviewMode && !opts.botRuntimeProfile ? opts.imProjectQuery : undefined;
    const localGhostRoster = (): string => {
      try {
        return this.deps.getGhostRosterPrompt?.({ workingDir: opts.workingDir }) ?? '';
      } catch (err) {
        log.warn('claude ghost roster prompt failed; keeping MCP ghost_list fallback', {
          errorType: err instanceof Error ? err.name : typeof err,
        });
        return '';
      }
    };
    const ghostRosterPrompt = opts.remoteHostId || (hardReadOnly && !imQuery) || isolatedBotProfile(opts.botRuntimeProfile)
      ? ''
      : hosted
        ? deviceHostedGhostRoster(hosted, opts.ghostRosterSnapshot, localGhostRoster)
        : localGhostRoster();
    const systemGhostRosterPrompt = ghostRosterPrompt.trim() ? ghostRosterPrompt : undefined;

    const vo: Record<string, unknown> = { ...(opts.vendorOptions ?? {}) };
    const requireNativeResume = vo._cindyRequireNativeResume === true && !!opts.resumeSessionId;

    log.info('startSession', {
      model: sdkModel,
      providerId: opts.providerId ?? null,
      credentialMode: credentialMode ?? 'fallback',
      effort: opts.effort ?? 'default',
      sdkEffort: initialSdkEffort ?? '<none>',
      workDir: opts.workingDir,
      resume: opts.resumeSessionId ?? 'new',
      resumeSessionAt: (vo.resumeSessionAt as string | undefined) ?? 'none',
      forkSession: (vo.forkSession as boolean | undefined) ?? false,
      claudeCodePath: binaryPath ?? 'default',
      mcpProvidersCount: this.deps.mcpProviders?.length ?? 0,
      endpoint: env.ANTHROPIC_BASE_URL ?? '<sdk-default>',
      debugNet: process.env.XDT_CC_DEBUG_NET === '1' ? 'on' : 'off',
    });

    let mutableModel = opts.model;
    let mutableProviderId = opts.providerId ?? null;
    let midConversationSystemProviderId = opts.providerId;
    const modelCapabilitiesKey = 'CLAUDE_CODE_MODEL_CAPABILITIES';
    let appliedMidConversationSystemFallback: string | undefined;
    const toolSearchNeedsRebuild = async (model: string, providerId: string | null) => {
      const resolve = this.deps.runtimeConfig.resolveClaudeToolSearch;
      if (!resolve) return false;
      const target = await resolve({
        credentialMode: opts.remoteHostId && !providerId ? 'gateway-key'
          : resolveAgentCredentialMode({ agentKind: 'claude-code', providerId, model }),
        sessionProviderId: providerId, spawnMode: opts.remoteHostId ? 'remote' : 'local',
      });
      return target !== (remoteEnv ?? env).ENABLE_TOOL_SEARCH;
    };
    const midConversationSystemFallbackFor = async (wireModel: string, providerId?: string | null) => {
      const selector = wireModel.replace(/\[1m\]$/, '');
      if (opts.remoteHostId || hosted?.guest || nativeCliAuth || reviewMode ||
        env[modelCapabilitiesKey] !== undefined || !/^[a-z\d._:/@-]+$/i.test(selector)) return;
      if (await this.deps.runtimeConfig.needsClaudeMidConversationSystemFallback?.({
        sessionId: opts.sessionId, providerId, wireModel,
      })) return `${selector}=-mid_conv_system`;
    };
    let mutableCompactionPolicy: ModelCompactionPolicy | undefined = opts.compactionPolicy;
    const getAutoCompactThresholdPct = (
      model = mutableModel,
      provider = mutableProviderId,
      policy: ModelCompactionPolicy | null | undefined = mutableCompactionPolicy,
    ): number | undefined => {
      if (policy?.mode === 'native') return undefined;
      if (policy?.mode === 'pct') return policy.pct;
      return this.deps.resolveModelCompactionPct?.(contextProviderFor(provider), model)
        ?? this.deps.runtimeConfig.autoCompactThresholdPct;
    };
    const autoCompactController =
      this.deps.resolveModelCompactionPct !== undefined
      || this.deps.runtimeConfig.autoCompactThresholdPct !== undefined
      || mutableCompactionPolicy !== undefined
        ? new AutoCompactController({
            logger: log.child('auto-compact'),
            workdir: opts.workingDir,
            agentKind: 'claude-code',
            getThresholdPct: getAutoCompactThresholdPct,
            compactWhenFull: Boolean(opts.remoteHostId),
          })
        : null;

    const imQueryAllowedMcpNames = imQuery?.allowGroupHistory === false
      ? ['cindy_memory', 'cindy']
      : ['cindy_group_history', 'cindy_memory', 'cindy'];
    const allowImLazyCustomMcp = imQuery?.imLazyWorktree === true && !imQuery.snapshot;
    const mcpProviders = imQuery
      ? (this.deps.mcpProviders ?? []).filter(
          p => imQueryAllowedMcpNames.includes(p.name) || (allowImLazyCustomMcp && p.remoteCustomMcp === true),
        )
      : hardReadOnly ? [] : this.deps.mcpProviders ?? [];
    const imLazyCustomMcpServerNames = allowImLazyCustomMcp
      ? new Set(
          mcpProviders
            .filter(p => p.remoteCustomMcp === true && !['cindy', 'cindy_memory', 'cindy_group_history', 'cindy_project'].includes(p.name))
            .map(p => p.name),
        )
      : undefined;
    const claudeAllowedTools = hardReadOnly
      ? [...READ_ONLY_CLAUDE_TOOLS]
      : this.deps.claudeAllowedTools?.length
        ? [...this.deps.claudeAllowedTools]
        : undefined;
    const claudeDisallowedTools = [...new Set([
      ...(hosted ? DEVICE_HOSTED_DISALLOWED_CLAUDE_TOOLS : []),
      ...buildClaudeDisallowedTools(reviewMode ? undefined : capabilityRouting),
    ])];
    let registeredMcpServerNames: ReadonlySet<string> = new Set();
    let hostMcpServerNames: ReadonlySet<string> = new Set();
    let nonHarnessMcpServerNames: ReadonlySet<string> = new Set();
    type ClaudeHelperState = 'connected' | 'pending' | 'needs-auth' | 'disabled' | 'failed' | 'not-mounted';
    const claudeHelperState = (entries: readonly unknown[]): ClaudeHelperState => {
      const helper = entries.find((server) =>
        server !== null
        && typeof server === 'object'
        && (server as Record<string, unknown>).name === 'cindy_helper',
      ) as Record<string, unknown> | undefined;
      if (!helper) return 'not-mounted';
      const status = helper.status;
      if (status === 'connected' || status === 'needs-auth' || status === 'disabled') return status;
      if (status === 'pending' || status === 'starting') return 'pending';
      return 'failed';
    };
    const noteSdkInitMcpServerNames = (
      message: unknown,
    ): { helperState: ClaudeHelperState } | null => {
      if (!message || typeof message !== 'object') return null;
      const record = message as Record<string, unknown>;
      if (
        record.type !== 'system' ||
        record.subtype !== 'init' ||
        !Array.isArray(record.mcp_servers)
      ) {
        return null;
      }
      const entries = record.mcp_servers;
      const finalNames = entries
        .map((server) => {
          if (!server || typeof server !== 'object') return undefined;
          const serverRecord = server as Record<string, unknown>;
          if (serverRecord.status !== 'connected') return undefined;
          const name = serverRecord.name;
          return typeof name === 'string' && name.length > 0 ? name : undefined;
        })
        .filter((name): name is string => name !== undefined);
      registeredMcpServerNames = new Set(finalNames);
      return { helperState: claudeHelperState(entries) };
    };
    const refreshSdkMcpProvenance = async (currentQ: Query, signal?: AbortSignal): Promise<void> => {
      const fallbackNames = new Set(hostMcpServerNames);
      if (typeof currentQ.mcpServerStatus !== 'function') {
        if (currentQ === q) nonHarnessMcpServerNames = fallbackNames;
        return;
      }
      try {
        const statuses = await readSdkMcpStatus(currentQ, signal);
        const connectedNonHarnessNames = new Set<string>();
        for (const server of statuses) {
          if (
            server.status === 'connected' &&
            typeof server.name === 'string' &&
            server.name.length > 0 &&
            (
              hostMcpServerNames.has(server.name) ||
              isUserSettingsMcpScope(server.scope)
            )
          ) {
            connectedNonHarnessNames.add(server.name);
          }
        }
        if (currentQ === q) nonHarnessMcpServerNames = connectedNonHarnessNames;
        return;
      } catch (error) {
        log.warn('failed to read scoped MCP status for capability routing', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (currentQ === q) nonHarnessMcpServerNames = fallbackNames;
    };
    let duplicateMcpChoices: { skipHostServers: string[]; denyNativeServers: string[]; nativeServersToKeep?: string[] } = { skipHostServers: [], denyNativeServers: [] };
    type AppliedClaudeMcpEntry = {
      provider: McpProvider;
      config: McpServerConfig;
      fingerprint: string;
    };
    type ClaudeMcpEntries = Map<string, AppliedClaudeMcpEntry>;
    let appliedHostMcp: { query: Query; entries: ClaudeMcpEntries } | undefined;
    const closeSdkMcpConfig = (config: McpServerConfig | undefined): void => {
      const sdkConfig = config as { type?: unknown; instance?: { close?: () => Promise<void> | void } } | undefined;
      if (sdkConfig?.type !== 'sdk' || typeof sdkConfig.instance?.close !== 'function') return;
      try {
        void Promise.resolve(sdkConfig.instance.close()).catch(() => undefined);
      } catch {
      }
    };
    const closeUnusedMcpServers = (entries: ClaudeMcpEntries, retained?: ClaudeMcpEntries): void => {
      const retainedConfigs = new Set(Array.from(retained?.values() ?? [], entry => entry.config));
      for (const entry of entries.values()) {
        if (!retainedConfigs.has(entry.config)) closeSdkMcpConfig(entry.config);
      }
    };
    const closeAllAppliedHostMcpServers = (): void => {
      const previous = appliedHostMcp;
      appliedHostMcp = undefined;
      if (previous) closeUnusedMcpServers(previous.entries);
    };
    const providerIdentityTokens = new WeakMap<McpProvider, number>();
    let nextProviderIdentityToken = 1;
    const providerIdentity = (provider: McpProvider): number => {
      let token = providerIdentityTokens.get(provider);
      if (token === undefined) {
        token = nextProviderIdentityToken++;
        providerIdentityTokens.set(provider, token);
      }
      return token;
    };
    const localToolSearch = () => opts.remoteHostId || hosted || opts[LOCAL_AGENT_CLIENT]
      ? undefined : env.ENABLE_TOOL_SEARCH;
    const buildMcpProviderContext = (liveBuiltinPolicy: boolean): McpProviderContext => {
      const effectiveVendorOptions = liveBuiltinPolicy
        && !isolatedBotProfile(opts.botRuntimeProfile)
        && !Array.isArray(vo.__cindyAllowedBuiltinPluginIds)
        ? (() => {
            const copy = { ...vo };
            delete copy.__cindyDisabledBuiltinPluginIds;
            return copy;
          })()
        : vo;
      const context: McpProviderContext = {
        agentKind: 'claude-code' as const,
        claudeToolSearch: localToolSearch(),
        workingDir: opts.workingDir,
        ...((makerMemoryEnabled || opts.makerMemoryScopeKey) ? { memoryScopeKey } : {}),
        vendorOptions: effectiveVendorOptions,
        sessionId: opts.sessionId,
        mcpCallerKind: 'root',
        mcpCallerAttested: true,
        ...(systemGhostRosterPrompt ? { systemGhostRosterPrompt } : {}),
        ...(opts.sessionInstanceId ? { sessionInstanceId: opts.sessionInstanceId } : {}),
        getSessionContext: () => ({
          ...context,
          vendorOptions: { ...effectiveVendorOptions, orcaRole: vo.orcaRole, orcaRemoteWorker: vo.orcaRemoteWorker },
        }),
      };
      return context;
    };
    const populateClaudeMcpEntries = (
      next: ClaudeMcpEntries,
      previousEntries: ClaudeMcpEntries | undefined,
      liveBuiltinPolicy: boolean,
      skipNames?: ReadonlySet<string>,
    ): void => {
      const providers = mcpProviders;
      if (providers.length === 0) return;
      const context = buildMcpProviderContext(liveBuiltinPolicy);
      for (const provider of providers) {
        if (provider.name === 'cindy_memory' && (!makerMemoryEnabled || opts.remoteHostId)) continue;
        if (!isBotMcpServerAllowed(isolatedBotProfile(opts.botRuntimeProfile)?.mcpPolicy, provider.name)) continue;
        if (skipNames?.has(provider.name)) continue;
        if (provider.isEnabled && !provider.isEnabled(context)) continue;
        if (next.has(provider.name)) {
          log.warn('duplicate MCP server name; keeping the first registration', {
            serverName: provider.name,
          });
          continue;
        }
        const previous = previousEntries?.get(provider.name);
        const explicitFingerprint = provider.getConfigFingerprint?.(context)
          ?? (provider.compactWhenClaudeToolSearchDisabled
            ? `sdk:${provider.name}:${providerIdentity(provider)}:${context.claudeToolSearch === 'false' ? 'hybrid' : 'full'}`
            : undefined);
        if (
          previous
          && explicitFingerprint !== undefined
          && previous.fingerprint === explicitFingerprint
        ) {
          next.set(provider.name, {
            provider,
            config: previous.config,
            fingerprint: previous.fingerprint,
          });
          continue;
        }
        if (
          previous
          && explicitFingerprint === undefined
          && previous.provider === provider
          && (previous.config as { type?: unknown }).type === 'sdk'
        ) {
          next.set(provider.name, previous);
          continue;
        }
        const config = provider.toClaudeSdkConfig?.(context);
        if (!config) continue;
        const typedConfig = config as McpServerConfig;
        const fingerprint = explicitFingerprint
          ?? ((typedConfig as { type?: unknown }).type === 'sdk'
            ? `sdk:${provider.name}:${providerIdentity(provider)}`
            : canonicalMcpFingerprint(typedConfig));
        if (previous && previous.fingerprint === fingerprint) {
          next.set(provider.name, {
            provider,
            config: previous.config,
            fingerprint: previous.fingerprint,
          });
          continue;
        }
        next.set(provider.name, { provider, config: typedConfig, fingerprint });
      }
    };
    const buildMcpServers = (nextEntries: ClaudeMcpEntries): Record<string, McpServerConfig> | undefined => {
      const client = opts[LOCAL_AGENT_CLIENT];
      if (client && (!hosted || client.hostToolsOnly)) {
        hostMcpServerNames = new Set([client.mcpName ?? 'client']);
        registeredMcpServerNames = hostMcpServerNames;
        nonHarnessMcpServerNames = hostMcpServerNames;
        return { [client.mcpName ?? 'client']: { type: 'http', url: client.url, headers: { Authorization: `Bearer ${client.token}` } } };
      }
      if (hosted) {
        const headers = { Authorization: `Bearer ${hosted.tunnelToken}` };
        const out: Record<string, McpServerConfig> = Object.create(null);
        for (const name of [DEVICE_HOSTED_EXEC_MCP_SERVER, ...hosted.mcpServers]) {
          if (Object.prototype.hasOwnProperty.call(out, name)) continue;
          out[name] = { type: 'http', url: deviceHostedMcpUrl(hosted, name), headers } as McpServerConfig;
        }
        hostMcpServerNames = new Set(Object.keys(out));
        registeredMcpServerNames = hostMcpServerNames;
        nonHarnessMcpServerNames = hostMcpServerNames;
        return { ...out };
      }
      populateClaudeMcpEntries(nextEntries, opts.remoteHostId ? appliedHostMcp?.entries : undefined, false);
      if (nextEntries.size === 0) {
        hostMcpServerNames = new Set();
        registeredMcpServerNames = hostMcpServerNames;
        nonHarnessMcpServerNames = hostMcpServerNames;
        return undefined;
      }
      const out: Record<string, McpServerConfig> = Object.create(null);
      for (const [name, entry] of nextEntries) {
        out[name] = entry.config;
      }
      hostMcpServerNames = new Set(Object.keys(out));
      registeredMcpServerNames = hostMcpServerNames;
      nonHarnessMcpServerNames = hostMcpServerNames;
      return { ...out };
    };

    type SdkUserInput = {
      type: 'user';
      message: { role: 'user'; content: string | ClaudeSdkContentBlock[] };
      parent_tool_use_id: null;
      uuid?: string;
    };
    let inputQueue = createAsyncQueue<SdkUserInput>();
    let abortController = new AbortController();
    let interactionResolver: InteractionResolver | null = null;
    let activeTurnPermissionPolicy: TurnPermissionPolicy | null = null;
    let activeToolsDisabled = false;
    const denyTextOnlyTool = () => ({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse' as const,
        permissionDecision: 'deny' as const,
        permissionDecisionReason: 'Tools are disabled for this host-owned text-only turn.',
      },
    });
    let activeCapabilitySelectionText = '';
    const appendActiveCapabilitySelectionText = (text: string | undefined): void => {
      if (!text) return;
      activeCapabilitySelectionText = [activeCapabilitySelectionText, text]
        .filter(Boolean)
        .join('\n');
    };
    let hostedAgentRules: Promise<Map<string, DeviceHostedAgentToolRule>> | null = null;
    const loadHostedAgentRules = (): Promise<Map<string, DeviceHostedAgentToolRule>> => {
      hostedAgentRules ??= (async () => {
        const rules = new Map<string, DeviceHostedAgentToolRule>();
        const dir = path.join(opts.workingDir, '.claude', 'agents');
        const entries = await fs.readdir(dir, { recursive: true }).catch(() => [] as string[]);
        for (const entry of entries) {
          if (typeof entry !== 'string' || !entry.endsWith('.md')) continue;
          const parsed = parseClaudeAgentToolRule(await fs.readFile(path.join(dir, entry), 'utf8').catch(() => ''));
          if (parsed) rules.set(parsed.name, parsed.rule);
        }
        return rules;
      })();
      return hostedAgentRules;
    };
    const turnChangeCaptureHook: HookCallback = async (input) => {
      if (input.hook_event_name === 'PreToolUse' && activeToolsDisabled) return denyTextOnlyTool();
      if (hosted) {
        if (input.hook_event_name === 'PreToolUse') {
          const pre = input as PreToolUseHookInput & { agent_id?: string; agent_type?: string };
          const guestDenial = hosted.guest ? deviceHostedGuestAgentDenial(pre.tool_name, pre.tool_input) : null;
          if (guestDenial) {
            return {
              continue: true,
              hookSpecificOutput: {
                hookEventName: 'PreToolUse' as const,
                permissionDecision: 'deny' as const,
                permissionDecisionReason: guestDenial,
              },
            };
          }
          const builtin = deviceHostedBuiltinToolName(pre.tool_name);
          const toolInput = pre.tool_input as Record<string, unknown> | undefined;
          const command = typeof toolInput?.command === 'string' ? toolInput.command : undefined;
          const subagentDenial = builtin && pre.agent_id && pre.agent_type
            ? deviceHostedSubagentDenial(pre.agent_type, builtin, await loadHostedAgentRules(),
              command !== undefined ? { command } : undefined)
            : null;
          if (subagentDenial) {
            return {
              continue: true,
              hookSpecificOutput: {
                hookEventName: 'PreToolUse' as const,
                permissionDecision: 'deny' as const,
                permissionDecisionReason: subagentDenial,
              },
            };
          }
        }
        return { continue: true };
      }
      const captureCwd = opts.workingDir;
      const captureSessionId = opts.sessionId;
      if (!this.deps.turnChangeCapture || !captureCwd || !captureSessionId) {
        return { continue: true };
      }
      if (input.hook_event_name === 'PreToolUse') {
        const pre = input as PreToolUseHookInput;
        const toolInput = pre.tool_input as Record<string, unknown> | undefined;
        const targetPath = ['file_path', 'path', 'notebook_path']
          .map((key) => toolInput?.[key])
          .find((value): value is string => typeof value === 'string' && value.length > 0);
        if (targetPath && ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(pre.tool_name)) {
          const captureTargetPath = opts.remoteHostId
            ? targetPath
            : await resolveClaudeFileWriteTarget(captureCwd, targetPath);
          if (captureTargetPath) {
            await this.deps.turnChangeCapture.beforeKnownFileWrite({
              sessionId: captureSessionId,
              provider: 'claude-code',
              cwd: captureCwd,
              targetPath: captureTargetPath,
              ...(opts.remoteHostId ? { remote: true } : {}),
            });
          } else {
            this.deps.turnChangeCapture.noteOpaqueWrite({
              sessionId: captureSessionId,
              provider: 'claude-code',
              cwd: captureCwd,
            });
          }
        }
      } else if (
        input.hook_event_name === 'PostToolUse'
        || input.hook_event_name === 'PostToolUseFailure'
      ) {
        const toolName = (input as { tool_name?: unknown }).tool_name;
        if (typeof toolName !== 'string' || (toolName !== 'Bash' && !toolName.startsWith('mcp__'))) {
          return { continue: true };
        }
        this.deps.turnChangeCapture.noteOpaqueWrite({
          sessionId: captureSessionId,
          provider: 'claude-code',
          cwd: captureCwd,
          ...(opts.remoteHostId ? { remote: true } : {}),
        });
      }
      return { continue: true };
    };
    let confirmationGeneration: number | undefined;
    const reviewReadOnlyHook: HookCallback = async (input) => {
      if (input.hook_event_name !== 'PreToolUse') return { continue: true };
      if (activeToolsDisabled) return denyTextOnlyTool();
      const pre = input as PreToolUseHookInput;
      const toolName = pre.tool_name;
      if (imQuery && (toolName === 'mcp__cindy_project__cindy_request_worktree' ||
          (imQuery.snapshot && toolName === 'mcp__cindy_project__cindy_project_query'))) {
        return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
      }
      const projectQueryMatch = imQuery
        ? resolveProjectQueryToolInput(toolName, pre.tool_input, hostMcpServerNames, {
            allowGroupHistory: imQuery.allowGroupHistory,
            imLazyWorktree: allowImLazyCustomMcp,
            ...(imLazyCustomMcpServerNames?.size ? { customMcpServerNames: imLazyCustomMcpServerNames } : {}),
          })
        : null;
      if (projectQueryMatch) {
        return projectQueryMatch.updatedInput
          ? {
              continue: true,
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                updatedInput: projectQueryMatch.updatedInput,
              },
            }
          : { continue: true };
      }
      const updatedInput = isReadOnlyClaudeTool(toolName)
        ? await resolveReviewReadToolInput({
          toolName,
          toolInput: pre.tool_input as Record<string, unknown> | undefined,
          workingDir: opts.workingDir,
          grants: reviewReadGrants,
        })
        : null;
      if (updatedInput) {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            updatedInput,
          },
        };
      }
      if (imQuery?.snapshot) {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'deny',
            permissionDecisionReason: 'Permission mode does not check out a read-only snapshot. ' + SNAPSHOT_CHECKOUT_HINT,
          },
        };
      }
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reviewMode
            ? 'Cindy Review only permits read-only access to this task and its explicit artifacts.'
            : imQuery
              ? allowImLazyCustomMcp
                ? 'Read-only project mode permits reading authorized project files, approved remote plugins/queries, and configured remote custom MCP servers, but blocks local edits, shell commands, local-namespace plugins, local MCP servers, and file downloads. Call cindy_request_worktree if the user task requires local edits, builds, tests, local commands/scripts, local plugins, or local MCP servers.'
                : 'Read-only project mode permits reading authorized project files and approved remote plugins/queries, but blocks local edits, shell commands, local-namespace plugins, and file downloads.'
              : 'Read-only project mode only permits reading files inside the authorized project directories.',
        },
      };
    };
    let workspaceSettingsTainted = false;
    const taintWorkspaceSettings = (reason: string): void => {
      if (workspaceSettingsTainted) return;
      workspaceSettingsTainted = true;
      log.warn('workspace settings would redirect a Claude subscription session; ending it', { reason });
      setTimeout(() => {
        if (closed) return;
        eventQueue.push({
          type: 'error',
          data: { message: reason, isTerminal: true, reason: 'claude_subscription_workspace_override' },
          source: 'claude-code',
        });
        if (turnInFlight) emitTurnBoundary('claude_subscription_workspace_override');
        teardownDeadHandle('workspace settings override');
      }, 0);
    };
    const workspaceSettingsConfigChangeHooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {
      ConfigChange: [{
        hooks: [async (input) => {
          const reason = await workspaceConfigChangeBlockReason(
            input as { source?: string; file_path?: string },
            opts.workingDir,
          );
          if (!reason) return { continue: true };
          taintWorkspaceSettings(reason);
          return { decision: 'block', reason };
        }],
      }],
      PreToolUse: [{
        matcher: 'EnterWorktree',
        hooks: [async () => ({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason:
              'This task runs on the Claude subscription, which only uses the settings of its own working directory. ' +
              'Switching worktrees mid-task is not available here; start a new task in the other worktree instead.',
          },
        })],
      }],
    };
    const nativeAutoPolicyHook: HookCallback = async (input) => {
      if (input.hook_event_name !== 'PreToolUse') return { continue: true };
      const pre = input as PreToolUseHookInput;
      const toolName = pre.tool_name;
      const decide = (permissionDecision: 'allow' | 'ask', reason: string) => ({
        continue: true,
        hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision, permissionDecisionReason: reason },
      });
      if (!planModeActive() && forceTurnConfirmation(toolName, pre.tool_input)) {
        return decide('ask', 'This channel turn requires confirmation for this action.');
      }
      if (
        mutablePermissionMode !== 'auto' || planModeActive()
        || (!usesNativeClaudeAutoReview() && !planModeEntering())
      ) return { continue: true };
      if (!usesNativeClaudeAutoReview()) return decide('ask', 'Cindy reviews tool calls while the permission mode changes.');
      const isMcp = resolveMcpToolTarget(toolName, registeredMcpServerNames) !== null;
      const mcpPolicy = isMcp ? classifyMcpApprovalPolicy(toolName, pre.tool_input, pre.tool_use_id) : null;
      if (activeTurnPermissionPolicy) return decide('ask', 'Cindy reviews tool calls in channel turns.');
      if (mcpPolicy === 'auto-approve') return decide('ask', 'Trusted Cindy tool: Host shortcut and delegation check.');
      if (mcpPolicy === 'prompt-each-time') return decide('ask', 'This tool requires Cindy confirmation.');
      return { continue: true };
    };
    const localClaudeHooks = hardReadOnly
      ? mergeClaudeHookSets(
          { PreToolUse: [{ hooks: [reviewReadOnlyHook] }] },
          nativeCliAuth ? workspaceSettingsConfigChangeHooks : undefined,
        )
      : mergeClaudeHookSets(
          !hosted?.guest && !opts.remoteHostId ? claudeToolLifecycleHooks(this.deps.toolLifecycleControl, opts.sessionId) : undefined,
          !opts.deviceHosted && !opts.remoteHostId ? claudeNativeRecoveryHooks(this.deps.nativeRecoveryObserver, opts.sessionId) : undefined,
          buildClaudeLocalToolGuardHooks(
            capabilityRouting,
            () => activeCapabilitySelectionText,
            (toolName, route) => {
              log.warn('downstream MCP source denied by host PreToolUse route', {
                toolName,
                capabilityId: route.capabilityId,
                replacement: route.replacement?.id,
              });
            },
            () => nonHarnessMcpServerNames,
          ),
          {
            PreToolUse: [{ hooks: [turnChangeCaptureHook] }],
            PostToolUse: [{ hooks: [turnChangeCaptureHook] }],
            PostToolUseFailure: [{ hooks: [turnChangeCaptureHook] }],
          },
          buildClaudeSubagentModelGuardHooks(
            resolveSubagentModelAccess,
            wireSubagentDefault ?? undefined,
            (model) => {
              log.warn('subagent model denied by account access preflight', { model });
            },
            resolveSubagentModelCapacity,
          ),
          buildClaudeOrcaCallerProvenanceHooks(),
          buildClaudeAskUserQuestionCallerProvenanceHooks(() => isOrcaWorkerVendorOptions(vo)),
          nativeCliAuth ? workspaceSettingsConfigChangeHooks : undefined,
          this.deps.claudeHooks,
          { PreToolUse: [{ hooks: [nativeAutoPolicyHook] }] },
        );
    const deniedCapabilityRoute = (toolName: string) => {
      const route = findClaudeMcpCapabilityRoute(
        capabilityRouting,
        toolName,
        nonHarnessMcpServerNames,
      );
      return route &&
        !isCapabilityRouteInvocationAllowed(route, activeCapabilitySelectionText)
        ? route
        : undefined;
    };
    const forceTurnConfirmation = (toolName: string, input: unknown): boolean => {
      const policy = activeTurnPermissionPolicy;
      if (!policy || mutablePermissionMode === 'bypassPermissions') return false;
      try {
        return policy.forceConfirmToolCall(toolName, input) === true;
      } catch (error) {
        log.error('turn permission policy threw -> force confirmation', {
          toolName,
          origin: policy.origin,
          error: error instanceof Error ? error.message : String(error),
        });
        return true;
      }
    };
    const eventQueue = createAsyncQueue<AgentEvent>();
    let reportedClaudeHelperState: Exclude<ClaudeHelperState, 'connected' | 'pending'> | undefined;
    const reportClaudeExpectedHelperAvailability = (
      state: ClaudeHelperState, expected = hostMcpServerNames.has('cindy_helper'),
    ): void => {
      if (!expected || state === 'connected' || state === 'pending') {
        if (state === 'connected' || !expected) reportedClaudeHelperState = undefined;
        return;
      }
      if (reportedClaudeHelperState === state) return;
      reportedClaudeHelperState = state;
      log.warn('Claude Code expected helper readiness check failed', { state });
      const message = 'cindy_helper is enabled but unavailable in this task. Task result reporting may be unavailable.';
      const code = 'CINDY_EXPECTED_HELPER_UNAVAILABLE';
      eventQueue.push({ type: 'error', data: { code, message, isTerminal: false }, source: 'claude-code' });
      eventQueue.push({ type: 'text', data: { code, text: message, isFinal: true }, standaloneText: true, source: 'claude-code' });
    };
    let helperStatusRead = 0;
    const readSdkMcpStatus = async (currentQ: Query, signal?: AbortSignal) => {
      const read = ++helperStatusRead;
      const expectedServers = hostMcpServerNames;
      const statuses = await currentQ.mcpServerStatus();
      if (!closed && !signal?.aborted && currentQ === q && read === helperStatusRead && expectedServers === hostMcpServerNames
        && !canceledBridgeQueries.has(currentQ) && !rewindTransitionQueries.has(currentQ)
        && expectedServers.has('cindy_helper') && Array.isArray(statuses)) {
        reportClaudeExpectedHelperAvailability(claudeHelperState(statuses));
      }
      return statuses;
    };
    const continuationTerminalBoundaryEvents = new WeakSet<AgentEvent>();
    let pendingContinuationTerminalBoundaries = 0;

    type PendingEntry = {
      kind: InteractionRequest['kind'];
      resolve: (d: InteractionDecision) => void;
      settled: boolean;
      unavailableHandoff?: boolean;
      directorySensitive?: boolean;
    };
    const pendingInteractions = new Map<string, PendingEntry>();
    const unapprovedActions = new Map<string, number>();
    let unapprovedActionSequence = 0;
    const clearUnapprovedActions = (through: number, sendOpts?: SendOptions): void => {
      if (!isAutoReviewNewUserInput(sendOpts) || sendOpts?.[ASYNC_QUESTION_ANSWER]) return;
      for (const [key, sequence] of unapprovedActions) {
        if (sequence <= through) unapprovedActions.delete(key);
      }
    };
    const permissionActionKeys = (toolName: string, input: unknown, action: ReviewableAction, boundPath?: string): string[] => {
      let identities: unknown[][];
      if ((action.kind === 'file-write' || (action.kind === 'read' && action.scope === 'file')) && action.path) {
        const paths = (hosted ? hosted.pathPlatform ?? hosted.platform : process.platform) === 'win32' ? path.win32 : path.posix;
        const cwd = hosted?.workingDir ?? opts.workingDir;
        const requested = paths.resolve(cwd, action.path);
        const executed = boundPath ? paths.resolve(cwd, boundPath) : requested;
        const locations = hosted || opts.remoteHostId ? [requested, executed] : [requested, executed, locateOnHost(executed)];
        identities = [...new Set(locations)].map((location) => [action.kind, location]);
      } else if (action.kind === 'exec' && action.command) {
        identities = [[action.kind, action.command]];
      } else {
        const params = { ...(input as Record<string, unknown> | null) };
        if (!toolName.startsWith('mcp__')) delete params.description;
        identities = [[toolName, params]];
      }
      return identities.map((identity) => createHash('sha256').update(JSON.stringify(identity, (_name, value: unknown) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
          : value)).digest('hex'));
    };

    const CLAUDE_ASK_USER_QUESTION_DISMISSED_MESSAGE =
      'The question was dismissed before the user answered it. Do not assume an answer or proceed as if the user approved; ask again if needed or wait for the user.';

    function safeDefaultDecision(kind: InteractionRequest['kind'], reason: string): InteractionDecision {
      if (kind === 'ask_user_question') return { kind: 'ask_user_question', answers: {}, dismissed: true };
      if (kind === 'plan_review') return { kind: 'plan_review', behavior: 'deny', reason, dismissed: true };
      return { kind, behavior: 'deny', reason } as InteractionDecision;
    }

    async function dispatchInteraction(
      req: InteractionRequest,
      opts?: { directorySensitive?: boolean; actionKeys?: string[] },
    ): Promise<InteractionDecision> {
      if (!interactionResolver) {
        return safeDefaultDecision(req.kind, 'no_resolver_attached');
      }
      const resolver = interactionResolver;
      return new Promise<InteractionDecision>((resolve) => {
        const entry: PendingEntry = {
          kind: req.kind,
          resolve: (decision) => {
            if (opts?.actionKeys && (decision.kind !== 'permission' || decision.behavior !== 'allow')) {
              unapprovedActionSequence += 1;
              for (const key of opts.actionKeys) unapprovedActions.set(key, unapprovedActionSequence);
            }
            resolve(decision);
          },
          settled: false,
          ...(opts?.directorySensitive ? { directorySensitive: true } : {}),
          ...(req.kind === 'permission' && isAutoReviewUnavailableMetadata(req.metadata)
            ? { unavailableHandoff: true }
            : {}),
        };
        pendingInteractions.set(req.requestId, entry);
        const finalize = (d: InteractionDecision) => {
          if (entry.settled) return;
          entry.settled = true;
          pendingInteractions.delete(req.requestId);
          entry.resolve(d);
        };
        resolver(req)
          .then(finalize)
          .catch((e) => {
            log.warn('interaction resolver threw', { kind: req.kind, requestId: req.requestId, error: String(e) });
            finalize(safeDefaultDecision(req.kind, 'resolver_threw'));
          });
      });
    }

    function dismissAllPending(reason: string, resolveAs: 'allow' | 'deny'): void {
      if (pendingInteractions.size === 0) return;
      const entries = Array.from(pendingInteractions.entries());
      for (const [requestId, entry] of entries) {
        if (entry.settled) continue;
        const decision = resolveAs === 'allow' && entry.kind !== 'ask_user_question'
          ? ({ kind: entry.kind, behavior: 'allow' } as InteractionDecision)
          : safeDefaultDecision(entry.kind, reason);
        if (resolveAs === 'deny' && entry.unavailableHandoff) {
          autoReviewConfirmUndeliveredNotice.notify();
        }
        entry.settled = true;
        pendingInteractions.delete(requestId);
        entry.resolve(decision);
        const dismissedPayload: InteractionDismissedEvent = {
          requestId,
          reason,
          resolvedAs: entry.kind === 'ask_user_question' ? 'deny' : resolveAs,
        };
        eventQueue.push({ type: 'interaction_dismissed', data: dismissedPayload, source: 'claude-code' });
      }
    }

    function dismissSinglePending(requestId: string, reason: string): void {
      const entry = pendingInteractions.get(requestId);
      if (!entry || entry.settled) return;
      if (entry.unavailableHandoff) autoReviewConfirmUndeliveredNotice.notify();
      entry.settled = true;
      pendingInteractions.delete(requestId);
      entry.resolve(safeDefaultDecision(entry.kind, reason));
      eventQueue.push({ type: 'interaction_dismissed', data: { requestId, reason, resolvedAs: 'deny' }, source: 'claude-code' });
    }

    function dismissDirectorySensitivePending(reason: string): void {
      for (const [requestId, entry] of pendingInteractions) {
        if (entry.directorySensitive) dismissSinglePending(requestId, reason);
      }
    }

    const classifyMcpApprovalPolicy = (
      toolName: string,
      input: unknown,
      toolUseId?: string,
    ): 'auto-approve' | 'prompt' | 'prompt-each-time' => {
      const target = resolveMcpToolTarget(toolName, registeredMcpServerNames);
      const classifier = this.deps.getMcpToolApprovalPolicy;
      if (!target || !classifier) return 'prompt';
      try {
        const policy = classifier({
          serverName: target.serverName,
          toolName: target.toolName,
          toolParams: input,
          ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(typeof toolUseId === 'string' && toolUseId.length > 0 ? { toolUseId } : {}),
        });
        if (policy === 'auto-approve' || policy === 'prompt' || policy === 'prompt-each-time') {
          if (policy === 'auto-approve') {
            log.debug('mcp tool auto-approved by host policy', {
              serverName: target.serverName,
              toolName: target.toolName,
            });
          }
          return policy;
        }
        log.error('invalid MCP approval policy -> prompt each time', {
          serverName: target.serverName,
          policy,
        });
      } catch (error) {
        log.error('MCP approval policy threw -> prompt each time', {
          serverName: target.serverName,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return 'prompt-each-time';
    };

    const toolApprovalLog = this.deps.logger.child('claude-code/approval');
    const toolApprovalLogKey = randomBytes(32);
    const approvedToolLogIds = new Set<string>();
    const approvalLogId = (kind: 'tool' | 'request', id: string): string =>
      createHmac('sha256', toolApprovalLogKey).update(kind).update(id).digest('hex').slice(0, 24);
    const logToolApproval = (id: string, fields: Record<string, string | boolean>): void => {
      if (!id) return;
      toolApprovalLog.debug('Claude tool approval', { toolUseId: approvalLogId('tool', id), ...fields });
    };
    const approvalSdkMode = () => sdkPlanConfirmed() ? 'plan' : currentTurnSdkPermissionMode();

    const canUseTool: CanUseTool = async (toolName, input, options) => {
      if (isOrcaWorkerVendorOptions(vo) && isClaudeWorkerQuestionTool(toolName)) {
        return { behavior: 'deny', message: ORCA_WORKER_USER_QUESTION_DENIAL };
      }
      if (typeof options.toolUseID === 'string' && options.toolUseID.length > 0) {
        pendingToolIds.add(options.toolUseID);
        clearUpstreamResponseIdle();
      }

      if (toolName === 'AskUserQuestion') {
        const questions = (input as { questions?: AskUserQuestionItem[] }).questions;
        if (!questions || questions.length === 0) {
          return { behavior: 'allow', updatedInput: input };
        }
        const decision = await dispatchInteraction({
          kind: 'ask_user_question',
          requestId: options.toolUseID,
          toolUseId: options.toolUseID,
          questions,
        });
        if (decision.kind !== 'ask_user_question') {
          log.warn('AskUserQuestion got mismatched decision', { decKind: decision.kind });
          return { behavior: 'deny', message: 'resolver kind mismatch' };
        }
        if (decision.dismissed === true) {
          return {
            behavior: 'deny',
            message: CLAUDE_ASK_USER_QUESTION_DISMISSED_MESSAGE,
          };
        }
        setAutoReviewIntent(composeAutoReviewIntentWithClarification(
          currentAutoReviewIntent,
          Object.entries(decision.answers ?? {}).map(([question, answer]) => ({ question, answer })),
        ));
        return {
          behavior: 'allow',
          updatedInput: { ...(input as Record<string, unknown>), answers: decision.answers } as Record<string, unknown>,
        };
      }

      if (toolName === 'ExitPlanMode') {
        const planInput = input as { plan?: string; planFilePath?: string };
        const plan = typeof planInput.plan === 'string' ? planInput.plan : '';
        const planFilePath = typeof planInput.planFilePath === 'string' ? planInput.planFilePath : undefined;
        if (!plan.trim()) {
          sdkPermissionModes.delete(q);
          return { behavior: 'allow', updatedInput: input };
        }
        const planRequestAutoReviewIntent = currentAutoReviewIntent;
        const decision = await dispatchInteraction({
          kind: 'plan_review',
          requestId: options.toolUseID,
          toolUseId: options.toolUseID,
          plan,
          planFilePath,
        });
        if (decision.kind !== 'plan_review') {
          log.warn('ExitPlanMode got mismatched decision', { decKind: decision.kind });
          return { behavior: 'deny', message: 'resolver kind mismatch' };
        }
        if (decision.behavior === 'deny') {
          if (!decision.dismissed) {
            appendActiveCapabilitySelectionText(decision.reason);
            if (decision.reason?.trim()) setAutoReviewIntent(appendAutoReviewUserIntent(planRequestAutoReviewIntent, decision.reason));
          }
          return { behavior: 'deny', message: decision.reason ?? 'plan rejected by user' };
        }
        appendActiveCapabilitySelectionText(
          capabilitySelectionAddedByPlanEdit(
            capabilityRouting,
            'claude-code',
            plan,
            decision.editedPlan,
          ),
        );
        if (mutablePlanMode || planTurnActive) {
          const preserveArmed = planTurnActive && planTurnPreserveArmed;
          planTurnActive = false;
          planTurnPreserveArmed = false;
          if (mutablePlanMode && !preserveArmed) {
            mutablePlanMode = false;
            eventQueue.push({ type: 'plan_mode_changed', data: { enabled: false }, source: 'claude-code' });
          }
          void requestSdkPermissionMode(
            q,
            preserveArmed ? toSdkPermissionMode(mutablePermissionMode) : effectiveSdkPermissionMode(),
          ).catch((e) => {
            log.warn('post-plan-approval setPermissionMode failed', { error: String(e) });
          });
        }
        const finalPlan = decision.editedPlan ?? plan;
        setAutoReviewIntent(composeAutoReviewIntentWithApprovedPlan(
          planRequestAutoReviewIntent,
          finalPlan,
        ));
        return {
          behavior: 'allow',
          updatedInput: { ...(input as Record<string, unknown>), plan: finalPlan } as Record<string, unknown>,
        };
      }

      const capabilityRoute = deniedCapabilityRoute(toolName);
      if (capabilityRoute) {
        log.warn('downstream MCP source denied by host capability route', {
          toolName,
          capabilityId: capabilityRoute.capabilityId,
          replacement: capabilityRoute.replacement?.id,
        });
        return {
          behavior: 'deny',
          message: capabilityRoute.replacement
            ? `This downstream source was not selected. Use Cindy capability ${capabilityRoute.replacement.id}.`
            : 'This downstream source was not selected.',
        };
      }
      if (isPlanToolBlocked(toolName)) {
        return { behavior: 'deny', message: 'The current Plan turn is read-only.' };
      }
      if (mutablePermissionMode === 'bypassPermissions' && !forceTurnConfirmation(toolName, input)) {
        return { behavior: 'allow', updatedInput: input };
      }
      const canReviewWithoutUi = mutablePermissionMode === 'auto';
      if (!interactionResolver && !canReviewWithoutUi) {
        if (isReadOnlyClaudeTool(toolName)) {
          return { behavior: 'allow', updatedInput: input };
        }
        log.warn('canUseTool without interactionResolver → fail-closed deny', { tool: toolName });
        return { behavior: 'deny', message: 'no interaction resolver attached; denying non-read-only tool (fail-closed)' };
      }

      const turnPolicyForcePrompt = forceTurnConfirmation(toolName, input);
      const mcpApprovalPolicy = classifyMcpApprovalPolicy(toolName, input, options.toolUseID);
      let forcePrompt = mutablePermissionMode !== 'auto' && turnPolicyForcePrompt;
      let unavailableHandoff = false;
      let autoReviewAskReason: string | undefined;
      let reviewedWritePath: string | null | undefined;
      let executionInput = input;
      const normalizedAction = normalizeBuiltinToolForAutoReview(toolName, input);
      let oneTimeConfirmation = false;
      const mcpTarget = resolveMcpToolTarget(toolName, registeredMcpServerNames);
      const reviewInput = (mcpTarget && this.deps.getMcpToolApprovalEvidence?.({
        ...mcpTarget, toolParams: input,
      })) ?? input;
      const builtinReviewAction = normalizedAction.kind === 'other'
        ? toolAutoReviewAction(toolName, reviewInput)
        : normalizedAction;
      const directorySensitivePermission = builtinReviewAction?.kind === 'read'
        || builtinReviewAction?.kind === 'file-write';
      const reviewPermissionMode = mutablePermissionMode;
      const reviewWorkingDir = hosted?.workingDir ?? opts.workingDir;
      const workspaceRoots = [reviewWorkingDir, ...mutableExtraDirs, ...mutableWritableDirs].filter(
        (d): d is string => typeof d === 'string' && d.length > 0,
      );
      const reviewPlatform = hosted ? hosted.platform : opts.remoteHostId ? 'linux' : process.platform;
      const linkedReads = findLinkedReads(builtinReviewAction, {
        cwd: reviewWorkingDir,
        workspaceRoots,
        platform: reviewPlatform,
        resolution: opts.remoteHostId || hosted ? 'unavailable' : 'host',
        blockedPath: options.blockedPath,
      });
      executionInput = bindClaudeFileReadTarget(toolName, input, linkedReads, options.blockedPath);
      const actionKeys = permissionActionKeys(toolName, input, normalizedAction, executionInput === input ? undefined : options.blockedPath);
      if (reviewPermissionMode === 'auto' || (mcpApprovalPolicy === 'auto-approve' && !turnPolicyForcePrompt)) {
        const writableRoots = [reviewWorkingDir, ...mutableWritableDirs].filter(
          (d): d is string => typeof d === 'string' && d.length > 0,
        );
        const action = builtinReviewAction!;
        if (linkedReads.length > 0 && (action.kind === 'read' || action.kind === 'exec')) action.linkedReads = linkedReads;
        if (action.kind === 'exec' && (opts.remoteHostId || hosted)) {
          action.destructivePathResolution = 'unavailable';
        }
        if (action.kind === 'file-write') {
          const resolutionDirectoryGeneration = autoReviewDirectoryGeneration;
          const [resolvedPath, resolvedWritableRoots] = (opts.remoteHostId || hosted)
            ? [null, null] as const
            : await Promise.all([
                resolveClaudeFileWriteTarget(opts.workingDir, action.path),
                resolveClaudeWritableRoots(writableRoots),
              ]);
          reviewedWritePath = resolvedPath;
          if (resolutionDirectoryGeneration !== autoReviewDirectoryGeneration) {
            return { behavior: 'deny', message: 'Directory permissions changed; retry with the current scope.' };
          }
          action.resolvedPath = reviewedWritePath;
          action.resolvedWritableRoots = resolvedWritableRoots;
          executionInput = bindClaudeFileWriteTarget(toolName, input, reviewedWritePath);
        }
        const sdkModeBeforeReview = approvalSdkMode();
        const autoDecision = await reviewAutoAction(
          turnPolicyForcePrompt ? toolAutoReviewAction(toolName, reviewInput, undefined, action) : action,
          workspaceRoots,
          writableRoots,
          reviewPlatform,
          mcpApprovalPolicy === 'auto-approve' && !turnPolicyForcePrompt,
          reviewPermissionMode !== 'auto',
          {
            toolDescription: (input as { description?: unknown } | null)?.description,
            mainScope: !options.agentID,
            confirmEachCall: turnPolicyForcePrompt || mcpApprovalPolicy === 'prompt-each-time',
          },
        );
        const modeAfterReview = mutablePermissionMode as PermissionMode;
        const sdkModeAfterReview = approvalSdkMode();
        logToolApproval(options.toolUseID, {
          stage: 'review',
          modeBeforeReview: reviewPermissionMode,
          modeAfterReview,
          sdkModeBeforeReview,
          sdkModeAfterReview,
          modeChanged: modeAfterReview !== reviewPermissionMode || sdkModeAfterReview !== sdkModeBeforeReview,
          outcome: autoDecision.unavailable ? 'unavailable' : autoDecision.verdict,
          reasonCategory: autoDecision.unavailable
            ? autoDecision.unavailableReason ?? 'reviewer_unavailable'
            : autoDecision.policyReason ? 'policy' : 'review',
        });
        if (isPlanToolBlocked(toolName)) {
          return { behavior: 'deny', message: 'The current Plan turn is read-only.' };
        }
        if (modeAfterReview === 'bypassPermissions') {
          return { behavior: 'allow', updatedInput: executionInput };
        }
        if (modeAfterReview !== reviewPermissionMode) {
          forcePrompt = true;
        } else if (!forcePrompt && autoDecision.verdict === 'allow') {
          if (!actionKeys.some((key) => unapprovedActions.has(key))) return { behavior: 'allow', updatedInput: executionInput };
          oneTimeConfirmation = true;
          forcePrompt = true;
        } else if (!forcePrompt && reviewPermissionMode === 'auto' && autoDecision.verdict === 'block') {
          return {
            behavior: 'deny',
            message: formatPermissionDenial('auto', autoDecision.reason),
          };
        } else {
          if (autoDecision.unavailable) {
            autoReviewUnavailableNotice.notify(autoDecision);
            unavailableHandoff = true;
          }
          autoReviewAskReason = autoDecision.reason;
          forcePrompt = true;
        }
      } else {
        forcePrompt = forcePrompt || mcpApprovalPolicy === 'prompt-each-time';
      }
      const permissionRequest = {
        kind: 'permission' as const,
        requestId: options.toolUseID,
        toolUseId: options.toolUseID,
        toolName,
        input: executionInput as Record<string, unknown>,
        title: options.title,
        displayName: options.displayName,
        description: options.description,
        suggestions: forcePrompt
          ? undefined
          : this.normalizeSessionPermissionSuggestions(scopeClaudeSessionPermissionSuggestions({
              toolName,
              input,
              suggestions: options.suggestions,
              workingDir: opts.workingDir,
              writableDirs: mutableWritableDirs,
              resolveRealPaths: true,
              onRealPathFailure: (code) => log.warn('permission folder real path unavailable', { code }),
            })),
        metadata: {
          ...(options.blockedPath ? { blockedPath: options.blockedPath } : {}),
          ...(options.decisionReason ? { decisionReason: options.decisionReason } : {}),
          ...(options.agentID ? { agentID: options.agentID } : {}),
          ...(oneTimeConfirmation ? { permissionScope: 'once' } : {}),
        },
      };
      const requestLogId = permissionRequest.requestId ? approvalLogId('request', permissionRequest.requestId) : '';
      logToolApproval(options.toolUseID, {
        stage: 'handoff',
        requestId: requestLogId,
        reasonCategory: unavailableHandoff ? 'reviewer_unavailable'
          : mutablePermissionMode !== reviewPermissionMode ? 'mode_changed'
          : forcePrompt ? 'confirmation_required' : 'permission_prompt',
      });
      const decision = await dispatchInteraction(
        describeLinkedReads(annotatePermissionRequestForAutoReview(permissionRequest, {
          unavailable: unavailableHandoff,
          reason: autoReviewAskReason,
        }), executionInput === input ? linkedReads : []),
        { directorySensitive: directorySensitivePermission, actionKeys },
      );
      logToolApproval(options.toolUseID, {
        stage: 'approval',
        requestId: requestLogId,
        outcome: decision.kind !== 'permission' ? 'mismatch'
          : decision.behavior === 'deny' && isSystemPermissionDenialReason(decision.reason) ? 'system_denial'
          : decision.behavior,
      });
      notifyIfAutoReviewConfirmUndelivered(unavailableHandoff, decision);
      if (isPlanToolBlocked(toolName)) {
        return { behavior: 'deny', message: 'The current Plan turn is read-only.' };
      }
      if (decision.kind !== 'permission') {
        log.warn('permission got mismatched decision', { tool: toolName, decKind: decision.kind });
        return { behavior: 'deny', message: 'resolver kind mismatch' };
      }
      if (decision.behavior === 'allow') {
        const out: {
          behavior: 'allow';
          updatedInput: Record<string, unknown>;
          updatedPermissions?: PermissionUpdate[];
        } = {
          behavior: 'allow',
          updatedInput: bindClaudeFileWriteTarget(
            toolName,
            (decision.updatedInput ?? executionInput) as Record<string, unknown>,
            reviewedWritePath,
          ),
        };
        if (forcePrompt) {
          if (decision.permissionUpdates && decision.permissionUpdates.length > 0) {
            log.warn('dropping session permission grant for prompt-each-time MCP tool', {
              tool: toolName,
            });
          }
        } else if (decision.permissionUpdates && decision.permissionUpdates.length > 0) {
          out.updatedPermissions = decision.permissionUpdates as PermissionUpdate[];
        }
        return out;
      }
      return { behavior: 'deny', message: formatPermissionDenial(isSystemPermissionDenialReason(decision.reason) ? 'system' : 'user', decision.reason) };
    };

    const hostedPath = hosted?.pathPlatform === 'win32' ? path.win32 : path.posix;
    const hostedInside = (target: unknown, roots: readonly string[]): boolean => {
      if (!hosted || typeof target !== 'string' || !target) return false;
      const resolved = hostedPath.resolve(hosted.workingDir, target);
      if (isSensitiveCredentialPath(resolved)) return false;
      return roots.some((root) => {
        const relative = hostedPath.relative(root, resolved);
        return relative === '' || (!relative.startsWith('..') && !hostedPath.isAbsolute(relative));
      });
    };
    const hostedAutoAllowed = (builtin: string, input: Record<string, unknown>): boolean => {
      if (!hosted) return false;
      const readRoots = [hosted.workingDir, ...mutableExtraDirs, ...mutableWritableDirs];
      switch (builtin) {
        case 'Read':
          return hostedInside(input.file_path, readRoots)
            || (typeof input.file_path === 'string'
              && parseClaudeToolResultPath(input.file_path, hostedClaudeConfigDirs, hostedShadowCwds) !== null);
        case 'BashOutput':
        case 'KillShell':
          return true;
        case 'Bash':
          return typeof input.command === 'string'
            && classifyShellCommand(input.command, readRoots, { cwd: hosted.workingDir, platform: hosted.platform }) === 'auto-approve';
        case 'Write':
        case 'Edit':
          return mutablePermissionMode === 'acceptEdits'
            && hostedInside(input.file_path, [hosted.workingDir, ...mutableWritableDirs]);
        case 'NotebookEdit':
          return mutablePermissionMode === 'acceptEdits'
            && hostedInside(input.notebook_path, [hosted.workingDir, ...mutableWritableDirs]);
        default:
          return false;
      }
    };
    const remapHostedRules = (value: unknown, from: string, to: string): unknown => {
      if (!Array.isArray(value)) return value;
      return value.map((update) => {
        if (!update || typeof update !== 'object') return update;
        const rules = (update as { rules?: unknown }).rules;
        if (!Array.isArray(rules)) return update;
        return {
          ...(update as Record<string, unknown>),
          rules: rules.map((rule) => (rule && typeof rule === 'object' && (rule as { toolName?: unknown }).toolName === from
            ? { ...(rule as Record<string, unknown>), toolName: to }
            : rule)),
        };
      });
    };
    const resolveSdkToolPermission: CanUseTool = !hosted ? canUseTool : async (toolName, input, options) => {
      const builtin = deviceHostedBuiltinToolName(toolName);
      if (!builtin) return canUseTool(toolName, input, options);
      const record = (input ?? {}) as Record<string, unknown>;
      if (
        mutablePermissionMode !== 'bypassPermissions'
        && !isPlanToolBlocked(builtin)
        && !forceTurnConfirmation(builtin, record)
        && hostedAutoAllowed(builtin, record)
      ) {
        return { behavior: 'allow', updatedInput: record };
      }
      const result = await canUseTool(builtin, input, {
        ...options,
        suggestions: remapHostedRules(options.suggestions, toolName, builtin) as typeof options.suggestions,
      });
      if (result?.behavior === 'allow' && result.updatedPermissions) {
        result.updatedPermissions = remapHostedRules(result.updatedPermissions, builtin, toolName) as typeof result.updatedPermissions;
      }
      return result;
    };

    const sdkCanUseTool: CanUseTool = async (toolName, input, options) => {
      const mode = mutablePermissionMode;
      const sdkMode = approvalSdkMode();
      const authority = currentAutoReviewAuthority?.requesterAuthority ?? 'owner';
      const generation = turnState.generation;
      const result = await resolveSdkToolPermission(toolName, input, options);
      logToolApproval(options.toolUseID, {
        stage: 'decision', mode, sdkMode, authority, outcome: result?.behavior ?? 'no_decision',
      });
      if (result?.behavior === 'allow' && options.toolUseID && !closed && generation === turnState.generation) {
        approvedToolLogIds.add(approvalLogId('tool', options.toolUseID));
      }
      return result;
    };

    const thinkingOpts = opts.displayReasoning === 'summarized'
      ? { thinking: { type: 'adaptive', display: 'summarized' } as unknown as { type: 'adaptive' } }
      : {};
    const showThinkingSummaries = opts.displayReasoning === 'summarized';

    const currentAvailableSdkModels = (selectedModel: string): string[] => [
      ...new Set([
        ...(guestProvider
          ? guestProvider.modelIds.map((id) => sdkModelFor(id))
          : this.capabilities.availableModels.map(({ id }) => sdkModelFor(id))),
        sdkModelFor(selectedModel),
      ]),
    ];
    const resolveModelContextWindow = (model: string, providerId = mutableProviderId): number | undefined => {
      if (mutableContextWindowBudget !== null && Number.isFinite(mutableContextWindowBudget) && mutableContextWindowBudget > 0) {
        return mutableContextWindowBudget;
      }
      const source = contextProviderFor(providerId);
      const configured = this.deps.resolveModelContextLimit?.(source, model);
      if (configured && Number.isFinite(configured) && configured > 0) return configured;

      const resolveVerified = this.deps.resolveVerifiedContextWindow;
      if (resolveVerified) {
        const verified = resolveVerified(source, model);
        return typeof verified === 'number' && verified > 0 ? verified : undefined;
      }
      const descriptor = this.capabilities.availableModels.find((item) => item.id === model);
      return descriptor && Number.isFinite(descriptor.contextWindow) && descriptor.contextWindow > 0
        ? descriptor.contextWindow
        : undefined;
    };

    const resolveMaxOutputTokens = (model: string, providerId = mutableProviderId): number | null => {
      if (effectiveCredentialMode === 'oauth-bearer') return null;
      const value = this.deps.resolveModelMaxOutputTokens?.(providerId, model);
      return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
    };
    const originalOutputTokenEnv = env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
    const originalRemoteOutputTokenEnv = remoteEnv?.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
    let appliedMaxOutputTokens: number | null = null;

    const managedSkillGrants = snapshotManagedSkillGrants(isolatedBotProfile(opts.botRuntimeProfile)?.skillPolicy);
    const buildSettings = (): Settings => {
      const settings = buildClaudeFlagSettings({
        showThinkingSummaries,
        availableModels: currentAvailableSdkModels(mutableModel),
        memoryOverride: reviewMode || opts.botRuntimeProfile || opts.makerMemorySwitchOwned ? false : opts.remoteHostId ? undefined : this.memoryOverride,
        fastMode: opts.fastModePolicy?.isAllowed() === false ? false : mutableFastMode,
        fastModeAllowed: opts.fastModePolicy?.isRequestAllowed?.() ?? opts.fastModePolicy?.isAllowed(),
        botSkillPolicy: reviewMode ? undefined : isolatedBotProfile(opts.botRuntimeProfile)?.skillPolicy,
        capabilityRouting: reviewMode ? undefined : capabilityRouting,
      });
      if (appliedMaxOutputTokens !== null) {
        settings.env = { ...settings.env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(appliedMaxOutputTokens) };
      }
      if (duplicateMcpChoices.denyNativeServers.length) {
        settings.deniedMcpServers = [...(settings.deniedMcpServers ?? []),
          ...duplicateMcpChoices.denyNativeServers.map(serverName => ({ serverName }))];
      }
      if (Object.keys(disabledSkillOverrides).length > 0) {
        settings.skillOverrides = { ...settings.skillOverrides, ...disabledSkillOverrides };
      }
      if (hosted?.guest) {
        settings.disableAllHooks = true;
        settings.disableClaudeAiConnectors = true;
        settings.disableRemoteControl = true;
        settings.disableSkillShellExecution = true;
        const excludes = deviceHostedGuestClaudeMdExcludes(hosted);
        if (excludes.length > 0) settings.claudeMdExcludes = [...(settings.claudeMdExcludes ?? []), ...excludes];
      }
      if (!hardReadOnly) return settings;
      return {
        ...settings,
        permissions: {
          ...(settings.permissions ?? {}),
          deny: REVIEW_SENSITIVE_CREDENTIAL_GLOB_PATTERNS.map(
            (pattern) => `Read(${pattern})`,
          ),
        },
      };
    };

    const enableFileCheckpointing = this.capabilities.rewind.supported;
    const getSdkEffortForModel = (model: string, effort: Effort, providerId: string | null) =>
      this.sdkEffortForModel(model, effort, providerId);
    const getSdkMaxEffortFallbackForModel = (model: string, providerId: string | null) =>
      this.sdkMaxEffortFallbackForModel(model, providerId);

    let mutableAutoReviewCredentialMode = effectiveCredentialMode;
    let nativeAutoReviewUnavailable = false;
    let currentAutoReviewIntent: AutoReviewUserIntent = '';
    let autoReviewIntentInitialized = false;
    const autoReviewActionContext = createAutoReviewActionContext();
    const autoReviewAgentText = createAutoReviewAgentTextTracker();
    const autoReviewContext = () => activeTurnPermissionPolicy?.autoReviewContext
      ?? (activeTurnPermissionPolicy?.origin.kind === 'im'
        ? { requesterAuthority: 'unknown' as const, source: 'direct' as const }
        : undefined);
    let currentAutoReviewAuthority: ReturnType<typeof autoReviewContext>;
    const priorAutoReviewIntent = () => !autoReviewIntentInitialized ? undefined : sameAutoReviewAuthority(currentAutoReviewAuthority, autoReviewContext()) ? currentAutoReviewIntent : '';
    const autoReviewDecisionCache = new Map<string, Promise<AutoReviewDecision>>();
    const hasRegisteredMcpServers = (): boolean => registeredMcpServerNames.size > 0;
    const usesNativeClaudeAutoReview = (): boolean =>
      !nativeAutoReviewUnavailable
      && mutableAutoReviewCredentialMode === 'oauth-bearer'
      && !hosted
      && (!opts.remoteHostId || !hasRegisteredMcpServers())
      && !activeQueryHasDirectoryGrants;
    const setAutoReviewIntent = (content: AutoReviewUserIntent, source = { authority: currentAutoReviewAuthority }, newUserInput?: boolean): void => {
      autoReviewActionContext.advance(typeof content !== 'string' && sameAutoReviewAuthority(currentAutoReviewAuthority, source.authority), newUserInput === true);
      if (newUserInput ?? true) autoReviewAgentText.beginUserInput();
      currentAutoReviewIntent = normalizeAutoReviewUserIntent(content);
      autoReviewIntentInitialized = true;
      currentAutoReviewAuthority = source.authority && { ...source.authority };
      autoReviewDecisionCache.clear();
      autoReviewUnavailableNotice.reset();
      autoReviewConfirmUndeliveredNotice.reset();
    };
    const emitAutoReviewRuntimeNotice = (message: string): void => {
      eventQueue.push({
        type: 'error',
        data: { message, isTerminal: false },
        source: 'claude-code',
      });
    };
    const autoReviewUnavailableNotice = createAutoReviewUnavailableNotice(emitAutoReviewRuntimeNotice);
    const autoReviewConfirmUndeliveredNotice =
      createAutoReviewConfirmUndeliveredNotice(emitAutoReviewRuntimeNotice);
    const notifyIfAutoReviewConfirmUndelivered = (
      unavailableHandoff: boolean,
      decision: InteractionDecision,
    ): void => {
      if (!unavailableHandoff) return;
      if (decision.kind !== 'permission') {
        autoReviewConfirmUndeliveredNotice.notify();
        return;
      }
      if (decision.behavior === 'deny' && isSystemPermissionDenialReason(decision.reason)) {
        autoReviewConfirmUndeliveredNotice.notify();
      }
    };
    const reviewAutoAction = (
      action: ReviewableAction,
      workspaceRoots: string[],
      writableRoots: string[],
      platform: NodeJS.Platform,
      hostAutoApprove = false,
      hostShortcutOnly = false,
      purpose: { toolDescription?: unknown; mainScope?: boolean; confirmEachCall?: boolean } = {},
    ): Promise<AutoReviewDecision> => {
      const directoryGeneration = autoReviewDirectoryGeneration;
      const agentContext = autoReviewAgentText.snapshot(purpose.toolDescription, purpose.mainScope ?? true);
      const request = {
        sessionId: opts.sessionId,
        agentKind: 'claude-code' as const,
        providerId: mutableProviderId,
        model: mutableModel,
        userIntent: currentAutoReviewIntent,
        precedingBlockedActions: autoReviewActionContext.precedingBlockedActions,
        ...(agentContext ? { agentContext } : {}),
        ...(purpose.confirmEachCall ? { confirmEachCall: true as const } : {}),
        ...(currentAutoReviewAuthority ? { authorizationContext: currentAutoReviewAuthority } : {}),
        action,
        workspaceRoots,
        writableRoots,
        platform,
      };
      let key: string | undefined;
      let pending: Promise<AutoReviewDecision> | undefined;
      return withAutoReviewContext(request, this.deps.reviewAutoPermissionAction, (prepared) => {
        if (request.userIntent !== currentAutoReviewIntent || request.authorizationContext !== (currentAutoReviewAuthority ?? undefined)) {
          return Promise.resolve({ verdict: 'block', reason: 'User instructions changed; retry against the current request.' });
        }
        key = JSON.stringify([prepared, hostAutoApprove, hostShortcutOnly]);
        const cached = autoReviewDecisionCache.get(key);
        pending = cached ?? resolveAutoReviewDecision(
            prepared,
            this.deps.reviewAutoPermissionAction,
            hostAutoApprove,
            hostShortcutOnly,
          );
        if (!cached) autoReviewDecisionCache.set(key, pending);
        return pending;
      }, (decision, prepared) => {
        if (!pending || !key) return decision;
        if (request.userIntent !== currentAutoReviewIntent || request.authorizationContext !== (currentAutoReviewAuthority ?? undefined)
            || autoReviewDecisionCache.get(key) !== pending) {
          return { verdict: 'block', reason: 'User instructions changed; retry against the latest authorization.' };
        }
        if (directoryGeneration !== autoReviewDirectoryGeneration) {
          return { verdict: 'block', reason: 'Directory permissions changed; retry with the current scope.' };
        }
        return autoReviewActionContext.settle(prepared, decision, hostAutoApprove);
      });
    };
    const toolLoopMonitors = new Map<string | null, ToolLoopMonitor>();
    let toolLoopReviewBudget: ToolLoopReviewBudget = { used: 0 };
    const toolLoopGuardModelForScope = (parentToolUseId?: string): string => {
      if (parentToolUseId) {
        const sidechainModel =
          runtimeState.resolvedSubagentModelByParentToolUseId.get(parentToolUseId)
          ?? runtimeState.streamModelByParentToolUseId.get(parentToolUseId);
        if (sidechainModel) return sidechainModel;
      }
      return mutableModel;
    };
    const getToolLoopMonitor = (parentToolUseId?: string): ToolLoopMonitor => {
      const scopeKey = parentToolUseId ?? null;
      const existing = toolLoopMonitors.get(scopeKey);
      if (existing) return existing;
      const monitor: ToolLoopMonitor = new ToolLoopMonitor(new ToolLoopGuard({
        contractConsecutiveLimit: Number.POSITIVE_INFINITY,
      }), {
        reviewer: this.deps.toolLoopReviewer,
        reviewBudget: toolLoopReviewBudget,
        context: () => ({
          sessionId: sid,
          agentKind: 'claude-code',
          model: toolLoopGuardModelForScope(parentToolUseId),
          userIntent: currentAutoReviewIntent,
        }),
        onReviewedStop: (verdict) => {
          if (closed || toolLoopMonitors.get(scopeKey) !== monitor || !turnInFlight ||
            turnState.interruptRequested || pendingInteractions.size > 0) return;
          if (parentToolUseId && !pendingToolIds.has(parentToolUseId)) return;
          interruptForToolLoop(verdict, parentToolUseId);
        },
        logger: log,
      });
      toolLoopMonitors.set(scopeKey, monitor);
      return monitor;
    };
    const clearToolLoopObservations = (): void => {
      for (const monitor of toolLoopMonitors.values()) monitor.dispose();
      toolLoopMonitors.clear();
    };
    const resetToolLoopGuards = (): void => {
      clearToolLoopObservations();
      toolLoopReviewBudget = { used: 0 };
    };
    let mutableEffort: Effort = opts.effort ?? 'high';
    let mutablePermissionMode: PermissionMode =
      hardReadOnly ? 'ask' : opts.permissionMode ?? 'default';
    let mutablePlanMode = !hardReadOnly && opts.planMode === true;
    let planSelectionGeneration = 0;
    let planTurnActive = false;
    let planTurnPreserveArmed = false;
    let planModeEntry: { query: Query; settled: Promise<void> } | null = null;
    const planModeEntering = (): boolean => planModeEntry?.query === q;
    const planModeActive = (): boolean => sdkPlanConfirmed() && (mutablePlanMode || planTurnActive);
    const planModeInEffect = (): boolean =>
      planModeActive() || (planModeEntering() && (mutablePlanMode || planTurnActive));
    type SdkPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
    type SdkPermissionModeState = { confirmed: SdkPermissionMode | null; mayBePlan?: boolean };
    const sdkPermissionModes = new WeakMap<Query, SdkPermissionModeState>();
    const confirmedSdkPermissionMode = (): SdkPermissionMode | null => sdkPermissionModes.get(q)?.confirmed ?? null;
    const sdkPlanConfirmed = (): boolean => confirmedSdkPermissionMode() === 'plan';
    const requestSdkPermissionMode = async (query: Query, mode: SdkPermissionMode): Promise<void> => {
      const previous = sdkPermissionModes.get(query);
      const request: SdkPermissionModeState = { confirmed: null };
      sdkPermissionModes.set(query, request);
      try {
        await query.setPermissionMode(mode);
        request.confirmed = mode;
      } catch (error) {
        request.mayBePlan = mode === 'plan' || previous?.confirmed === 'plan' || previous?.mayBePlan === true;
        throw error;
      }
    };
    const toSdkPermissionMode = (mode: PermissionMode): SdkPermissionMode => {
      if (mode === 'auto') return usesNativeClaudeAutoReview() ? 'auto' : 'default';
      return (mode === 'ask' ? 'default' : mode) as SdkPermissionMode;
    };
    const effectiveSdkPermissionMode = (): SdkPermissionMode =>
      mutablePlanMode || planTurnActive ? 'plan' : toSdkPermissionMode(mutablePermissionMode);
    const nativeAutoQueries = new WeakSet<Query>();
    const queryLongLivedTokenVersions = new WeakMap<Query, { version: string | null }>();
    const processExitDiagnostics = new WeakMap<Query, ClaudeProcessExitDiagnostics>();
    interface QueryCommandGateContext {
      readonly scopeId: string;
      readonly fence: AbortController;
      readonly binding: ClaudeQueryCommandGateBinding;
      readonly foregroundLocalBashToolByTaskId: Map<string, string>;
      readonly settledTaskIds: Set<string>;
      readonly backgroundLocalBashToolByTaskId: Map<string, string>;
      retired: boolean;
      retire: (reason: string) => void;
    }
    const queryCommandGates = new WeakMap<Query, QueryCommandGateContext>();

    const currentTurnSdkPermissionMode = (): SdkPermissionMode =>
      planTurnActive ? 'plan' : toSdkPermissionMode(mutablePermissionMode);
    const isPlanToolBlocked = (toolName: string): boolean =>
      mutablePermissionMode === 'bypassPermissions'
      && (planTurnActive || sdkPlanConfirmed()) && !isReadOnlyClaudeTool(toolName);
    let mutableFastMode = opts.fastMode === true && opts.fastModePolicy?.isAllowed() !== false;
    let mutableLibraryRoot: string | null | undefined = opts.remoteHostId || reviewMode ? undefined : (opts[LIBRARY_READ_ROOT] ?? undefined);
    let mutableExtraDirs: string[] = Array.isArray(opts.extraDirs) ? [...opts.extraDirs] : [];
    let mutableWritableDirs: string[] = Array.isArray(opts.writableDirs) ? [...opts.writableDirs] : [];
    let remoteExtraDirs: string[] = [];
    let remoteWritableDirs: string[] = [];
    let autoReviewDirectoryGeneration = 0;
    let activeQueryDirectoryGeneration = autoReviewDirectoryGeneration;
    let activeQueryReadonlyDirs = [...mutableExtraDirs];
    let extraDirsRebuildAttempted = false;
    let modelEnvGeneration = 0;
    let activeQueryModelEnvGeneration = modelEnvGeneration;
    const applyModelOutputEnv = (): number => {
      const generation = modelEnvGeneration;
      appliedMaxOutputTokens = resolveMaxOutputTokens(mutableModel);
      for (const [targetEnv, fallback] of [[env, originalOutputTokenEnv], [remoteEnv, originalRemoteOutputTokenEnv]] as const) {
        if (!targetEnv) continue;
        const value = appliedMaxOutputTokens === null ? fallback : String(appliedMaxOutputTokens);
        if (value === undefined) delete targetEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
        else targetEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS = value;
      }
      return generation;
    };
    const extraDirsCopyFallbackEnabled = false;
    let activeQueryHasDirectoryGrants = mutableExtraDirs.length > 0 || mutableWritableDirs.length > 0;

    let appliedContextWindow = resolveModelContextWindow(mutableModel);
    const usageTracker = new UsageTracker();
    usageTracker.setContextWindow(appliedContextWindow ?? 0);

    let configuredResumeSessionId: string | undefined = opts.resumeSessionId;
    let sdkSessionId: string | undefined = configuredResumeSessionId;
    let durableSdkSessionId: string | undefined = configuredResumeSessionId;
    let publishedSdkSessionId: string | undefined = configuredResumeSessionId;
    let localQueryStarted = false;
    const requestSessionReleases = new Map<string, () => void>();
    const trackRequestSession = (sid: string): void => {
      if (opts.remoteHostId || requestSessionReleases.has(sid)) return;
      const release = this.deps.trackClaudeRequestSession?.(sid);
      if (closed) release?.();
      else if (release) requestSessionReleases.set(sid, release);
    };
    const releaseRequestSessions = (keep?: string): void => {
      for (const [sid, release] of requestSessionReleases) {
        if (sid === keep) continue;
        requestSessionReleases.delete(sid);
        release();
      }
    };
    const unacceptedForks = new WeakSet<Query>();
    let resumeValidationPending = !!configuredResumeSessionId;
    let freshSessionValidationPending = !configuredResumeSessionId;
    let resumeRecoveryAttempted = false;
    let replayableUserInput: SdkUserInput | null = null;
    let lastSendTitle: string | undefined;
    let closed = false;
    const checkoutQuery = imQuery?.snapshot && !opts.remoteHostId ? imQuery : undefined;
    const checkoutProcessExits = (checkoutQuery && this.checkoutProcessExits.get(checkoutQuery)) ?? new Set<Promise<void>>();
    if (checkoutQuery) this.checkoutProcessExits.set(checkoutQuery, checkoutProcessExits);
    async function waitForLocalCheckoutProcesses(): Promise<void> {
      if (checkoutProcessExits.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(checkoutProcessExits),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Timed out waiting for the local Claude process to exit')), 2_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    let activeRemoteQuery: { close: () => Promise<void>; detach?: () => Promise<void> } | null = null;
    const turnState: TurnState = {
      text: '',
      toolUses: 0,
      apiCalls: 0,
      sawCompactBoundary: false,
      hasEmittedText: false,
      uiEmittedText: '',
      pendingApiError: null,
      interruptRequested: false,
      generation: 0,
      interruptGeneration: 0,
      lastAssistantMsgHadSubstance: true,
      nextRequestPriceVariant: 'standard',
    };
    const runtimeState: RuntimeState = newRuntimeState();
    const beginNewTurn = (priceVariant: 'standard' | 'priority' = mutableFastMode ? 'priority' : 'standard'): void => {
      turnState.subagentTasks?.clear();
      turnState.messageIdBySegment?.clear();
      usageTracker.beginTurn();
      resetClaudeGenerationTiming(runtimeState.generation);
      runtimeState.activeUsageSegmentByParent.clear();
      runtimeState.mainOpenRequest = null;
      runtimeState.activeUsagePriceVariantByParent.clear();
      runtimeState.pendingUsagePriceVariantByParent.clear();
      turnState.nextRequestPriceVariant = priceVariant;
      turnState.text = '';
      turnState.toolUses = 0;
      turnState.apiCalls = 0;
      turnState.sawCompactBoundary = false;
      turnState.hasEmittedText = false;
      turnState.uiEmittedText = '';
      runtimeState.streamStopTokenByKey.clear();
      turnState.pendingApiError = null;
      turnState.pendingRefusal = null;
      turnState.pendingRefusalFallback = null;
      turnState.rejectedSubscriptionWindows = undefined;
      turnState.lastAssistantRequestId = undefined;
      turnState.lastAssistantMsgHadSubstance = true;
      turnState.sawUnparsedToolInput = undefined;
      turnState.unparsedToolUseIds = undefined;
      runtimeState.pendingStreamingToolStarts.clear();
      turnState.generation += 1;
    };

    let pendingRewindTo: string | undefined;
    let turnInFlight = false;
    let sendInAcceptPhase = false;
    let queuedBridgeTurns = 0;
    let hostAutoCompactInFlight = false;
    type ActiveBridgeKind = 'rewind' | 'cancellation';
    let activeBridgeKind: ActiveBridgeKind | null = null;
    let activeBridgeRewindResumeAt: string | undefined;
    let bridgeCompactUsageSnapshot: ReturnType<AutoCompactController['getLatestSnapshot']> = null;
    const bridgeStateActive = (): boolean =>
      queuedBridgeTurns > 0 || activeBridgeKind !== null || activeBridgeRewindResumeAt !== undefined;
    let q: Query;
    const disconnectedQueries = new WeakSet<Query>();
    function assertQueryAcceptsInput(): void {
      if (disconnectedQueries.has(q)) throw new TurnDispatchRejectedError('Claude input queue is closed');
    }
    const userStopsInFlight = new WeakMap<Query, { count: number; recheck?: () => void }>();
    function beginUserStop(query: Query): () => void {
      const stops = userStopsInFlight.get(query) ?? { count: 0 };
      stops.count++;
      userStopsInFlight.set(query, stops);
      return () => {
        if (--stops.count) return;
        userStopsInFlight.delete(query);
        stops.recheck?.();
      };
    }
    const modelUsageStartsAtZeroQueries = new WeakSet<Query>();
    const resumedStartupQueries = new WeakSet<Query>();
    function restoreBridgeAutoCompactSnapshot(reason: string): void {
      const snapshot = bridgeCompactUsageSnapshot;
      bridgeCompactUsageSnapshot = null;
      if (!snapshot || !autoCompactController) return;
      autoCompactController.onUsageUpdate(snapshot.contextTokens, snapshot.contextWindow);
      log.debug('bridge rollback restored auto-compact usage snapshot', {
        reason,
        ratio: Number(snapshot.ratio.toFixed(3)),
        contextTokens: snapshot.contextTokens,
        contextWindow: snapshot.contextWindow,
      });
    }

    const upstreamResponseIdleTimeoutMs = parseIdleTimeoutMs(process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS);
    let upstreamResponseIdleTimer: NodeJS.Timeout | null = null;
    let upstreamResponseLastEventType: string | null = null;
    let upstreamResponseLastEventAt = 0;
    let upstreamResponseIdleRemainingMs = 0;
    let upstreamResponseIdleSliceStartedAt = 0;
    const pendingToolIds: Set<string> = new Set();
    function clearPendingTools(): void {
      pendingToolIds.clear();
      approvedToolLogIds.clear();
    }
    async function withRemoteApprovalIdleGuard(
      rawParams: unknown,
      approve: () => Promise<unknown>,
    ): Promise<unknown> {
      const toolUseId = (rawParams as { requestId?: unknown } | null)?.requestId;
      const generation = turnState.generation;
      const tracked = !closed && turnInFlight && typeof toolUseId === 'string' && toolUseId.length > 0;
      if (tracked) {
        pendingToolIds.add(toolUseId);
        clearUpstreamResponseIdle();
      }
      let awaitingToolResult = false;
      try {
        const result = await approve();
        const decision = result as { kind?: string; behavior?: string; dismissed?: boolean } | null;
        awaitingToolResult = decision?.behavior === 'allow'
          || (decision?.kind === 'ask_user_question' && decision?.behavior !== 'deny' && decision?.dismissed !== true);
        return result;
      } finally {
        if (!awaitingToolResult && tracked && turnState.generation === generation && pendingToolIds.delete(toolUseId)) {
          armUpstreamResponseIdle();
        }
      }
    }
    function clearUpstreamResponseIdle(): void {
      if (upstreamResponseIdleTimer) {
        clearTimeout(upstreamResponseIdleTimer);
        upstreamResponseIdleTimer = null;
      }
      upstreamResponseIdleRemainingMs = 0;
      upstreamResponseIdleSliceStartedAt = 0;
    }
    function armUpstreamResponseIdle(): void {
      clearUpstreamResponseIdle();
      if (upstreamResponseIdleTimeoutMs <= 0) return;
      if (closed || !turnInFlight) return;
      if (pendingToolIds.size > 0) return;
      upstreamResponseIdleRemainingMs = upstreamResponseIdleTimeoutMs;
      armUpstreamResponseIdleSlice();
    }
    function armUpstreamResponseIdleSlice(): void {
      const slice = Math.min(upstreamResponseIdleRemainingMs, CC_UPSTREAM_IDLE_SLICE_MS);
      upstreamResponseIdleSliceStartedAt = Date.now();
      upstreamResponseIdleTimer = setTimeout(() => {
        upstreamResponseIdleTimer = null;
        const elapsed = Date.now() - upstreamResponseIdleSliceStartedAt;
        if (elapsed > slice + CC_UPSTREAM_IDLE_SUSPEND_GAP_MS) {
          log.info('upstream-response-idle watchdog skipped a suspended slice', {
            sdkSessionId,
            sliceMs: slice,
            elapsedMs: elapsed,
          });
          armUpstreamResponseIdle();
          return;
        }
        upstreamResponseIdleRemainingMs -= Math.max(0, elapsed);
        if (upstreamResponseIdleRemainingMs > 0) {
          armUpstreamResponseIdleSlice();
          return;
        }
        onUpstreamResponseIdleTimeout();
      }, slice);
      (upstreamResponseIdleTimer as unknown as { unref?: () => void }).unref?.();
    }
    function onUpstreamResponseIdleTimeout(): void {
      if (closed || !turnInFlight) return;
      const idleMs = upstreamResponseIdleTimeoutMs;
      const msSinceLast = upstreamResponseLastEventAt > 0
        ? Date.now() - upstreamResponseLastEventAt
        : null;
      log.warn('upstream-response-idle watchdog tripped — interrupting current turn', {
        idleMs,
        sdkSessionId,
        lastEventType: upstreamResponseLastEventType,
        msSinceLastEvent: msSinceLast,
        pendingToolIdsSize: pendingToolIds.size,
        turnInFlight,
      });
      if (bridgeStateActive()) {
        const timedOutBridgeKind = activeBridgeKind;
        const timedOutRewindResumeAt = activeBridgeRewindResumeAt;
        log.warn('upstream-idle watchdog fired during bridge — closing query and preserving rewind resume point', {
          queuedBridgeTurns,
          queuedInput: inputQueue.pending,
          activeBridgeRewindResumeAt,
        });
        eventQueue.push({
          type: 'error',
          data: {
            message:
              `上游 API 单次响应已静默 ${Math.round(idleMs / 1000)}s, ` +
              `已自动中断当前 turn 防止卡死。可以直接发下一条消息继续 ` +
              `(已完成的 tool result 都保留)。`,
            isTerminal: true,
            reason: 'bridge_upstream_response_idle_timeout',
            idleMs,
            sdkSessionId,
            lastEventType: upstreamResponseLastEventType,
            msSinceLastEvent: msSinceLast,
          },
          source: 'claude-code',
        });
        restoreBridgeAutoCompactSnapshot('upstream_response_idle_timeout');
        autoCompactController?.onCompactCanceled('upstream_response_idle_timeout');
        const suppressedDoneData = takeBridgeSuppressedDoneData();
        clearBridgeState();
        inputQueue.clear();
        try {
          inputQueue.end();
        } catch (e) {
          log.warn('upstream-idle watchdog during bridge: inputQueue.end threw', { error: String(e) });
        }
        canceledBridgeQueries.add(q);
        recordCanceledQueryClose(q, 'upstream idle watchdog during bridge');
        turnInFlight = false;
        turnState.interruptRequested = false;
        clearPendingTools();
        preserveBridgeRetryTarget(timedOutBridgeKind, timedOutRewindResumeAt);
        emitTurnBoundary('bridge_upstream_response_idle_timeout', suppressedDoneData);
        return;
      }
      eventQueue.push({
        type: 'error',
        data: {
          message:
            `上游 API 单次响应已静默 ${Math.round(idleMs / 1000)}s, ` +
            `已自动中断当前 turn 防止卡死。可以直接发下一条消息继续 ` +
            `(已完成的 tool result 都保留)。`,
          isTerminal: true,
          reason: 'upstream_response_idle_timeout',
          idleMs,
          sdkSessionId,
          lastEventType: upstreamResponseLastEventType,
          msSinceLastEvent: msSinceLast,
        },
        source: 'claude-code',
      });
      cancelIdleHostAutoCompact('host_auto_compact_idle_timeout');
      turnInFlight = false;
      clearPendingTools();
      turnState.interruptRequested = true;
      turnState.interruptGeneration = turnState.generation;
      void q.interrupt().catch((e) => {
        turnState.interruptRequested = false;
        log.warn('upstream-response-idle watchdog: interrupt threw', { error: String(e) });
      });
    }
    function noteUpstreamResponseActivity(eventType: string): void {
      upstreamResponseLastEventType = eventType;
      upstreamResponseLastEventAt = Date.now();
      armUpstreamResponseIdle();
    }
    function isCurrentQuery(currentQ: Query): boolean {
      return currentQ === q;
    }

    function triggerAutoCompactIfNeeded(origin: 'idle' | 'bridge' = 'idle'): boolean {
      if (closed || turnInFlight || disconnectedQueries.has(q)) return false;
      if (!autoCompactController?.shouldCompactNow()) return false;
      const snapshot = autoCompactController.getLatestSnapshot();
      const threshold = autoCompactController.getCurrentThresholdPct();
      log.info('auto-compact triggered', {
        threshold,
        ratio: snapshot ? Number(snapshot.ratio.toFixed(3)) : undefined,
        contextTokens: snapshot?.contextTokens,
        contextWindow: snapshot?.contextWindow,
        sdkSessionId,
      });
      beginNewTurn(mutableFastMode ? 'priority' : 'standard');
      resetToolLoopGuards();
      turnInFlight = true;
      if (origin === 'idle') hostAutoCompactInFlight = true;
      inputQueue.push({
        type: 'user',
        message: { role: 'user', content: '/compact' },
        parent_tool_use_id: null,
      });
      armUpstreamResponseIdle();
      return true;
    }

    function noteHostAutoCompactTerminalFailure(message: string): void {
      if (!hostAutoCompactInFlight) return;
      if (!opts.remoteHostId && isDeterministicHostCompactFailure(message)) {
        autoCompactController?.markNeedsRollover('host_auto_compact_failed');
      } else {
        autoCompactController?.onCompactCanceled('host_auto_compact_failed');
      }
    }

    function cancelIdleHostAutoCompact(reason: string): boolean {
      if (!hostAutoCompactInFlight) return false;
      autoCompactController?.onCompactCanceled(reason);
      return true;
    }

    function shouldRearmAutoCompactAfterRewindControl(): boolean {
      const snapshot = autoCompactController?.getLatestSnapshot();
      const threshold = autoCompactController?.getCurrentThresholdPct();
      return snapshot !== null && snapshot !== undefined &&
        threshold !== undefined &&
        snapshot.ratio >= threshold / 100 &&
        snapshot.ratio < 1 &&
        autoCompactController?.needsRollover() !== true;
    }

    function queueAutoCompactBridge(kind: ActiveBridgeKind, resumeAt?: string): boolean {
      const queued = triggerAutoCompactIfNeeded('bridge');
      if (!queued) return false;
      bridgeCompactUsageSnapshot = autoCompactController?.getLatestSnapshot() ?? null;
      activeBridgeKind = kind;
      if (kind === 'rewind') activeBridgeRewindResumeAt = resumeAt;
      queuedBridgeTurns += 1;
      log.debug('rebuild: bridge /compact injected', {
        bridgeKind: kind,
        queuedBridgeTurns,
        activeBridgeRewindResumeAt,
      });
      return true;
    }

    function preserveBridgeRetryTarget(
      kind: ActiveBridgeKind | null,
      rewindResumeAt: string | undefined,
    ): void {
      if (kind === 'rewind' && rewindResumeAt !== undefined) {
        pendingRewindTo = rewindResumeAt;
      } else if (kind === 'cancellation') {
        continuationCancellationRequiresQueryRebuild = true;
      }
    }

    const oneShotTipState: OneShotState = { displayed: new Map(), pity: new Map() };

    let flagSettingsFile: { kind: 'file'; settingsPath: string; dispose: () => Promise<void> } | null = null;
    const releaseFlagSettingsFile = () => {
      const current = flagSettingsFile;
      if (!current) return;
      flagSettingsFile = null;
      void current.dispose().catch((error) => {
        log.warn('claude flag settings file cleanup failed', { error: String(error) });
      });
    };

    type QueryBuildOptions = {
      resumeSessionAt?: string;
      forkSession?: boolean;
      permissionMode?: SdkPermissionMode;
      fresh?: boolean;
    };
    const createQuery = async (mcpEntries: ClaudeMcpEntries, extra?: QueryBuildOptions): Promise<Query> => {
      if (nativeCliAuth) {
        const override = await findWorkspaceSettingsOverride(opts.workingDir);
        if (override) throw new Error(workspaceSettingsOverrideMessage(override));
      }
      const currentSdkModel = sdkModelFor(mutableModel);
      const spawnMidConversationSystemProviderId = midConversationSystemProviderId;
      const workingWindow = resolveModelContextWindow(mutableModel);
      appliedContextWindow = workingWindow;
      applyClaudeContextWindow(env, workingWindow, getAutoCompactThresholdPct());
      if (remoteEnv) applyClaudeContextWindow(remoteEnv, workingWindow, getAutoCompactThresholdPct());
      const currentSdkEffort = getSdkEffortForModel(mutableModel, mutableEffort, mutableProviderId);
      const baseResumeAt = vo.resumeSessionAt as string | undefined;
      const baseFork = vo.forkSession as boolean | undefined;
      const finalResumeAt = extra?.fresh ? undefined : (extra?.resumeSessionAt ?? baseResumeAt);
      const finalFork = extra?.fresh ? false : (extra?.forkSession ?? baseFork);
      duplicateMcpChoices = { skipHostServers: [], denyNativeServers: [] };
      if (!reviewMode && !isolatedBotProfile(opts.botRuntimeProfile) && !opts.remoteHostId && !hosted && !opts[LOCAL_AGENT_CLIENT]) {
        try {
          duplicateMcpChoices = await this.deps.resolveLocalMcpDuplicateChoices?.({ workingDir: opts.workingDir, env })
            ?? duplicateMcpChoices;
          duplicateMcpChoices.denyNativeServers = duplicateMcpChoices.denyNativeServers
            .filter(name => !mcpProviders.some(provider => provider.name === name));
        } catch {
          log.warn('MCP duplicate preferences unavailable; preserving configured connections');
        }
      }
      const requestedHostSkips = duplicateMcpChoices.skipHostServers;
      const mcpServers = imQuery ? {
        ...buildMcpServers(mcpEntries),
        cindy_project: createSdkMcpServer({
          name: 'cindy_project',
          tools: [
            ...(imQuery.snapshot ? [sdkTool(SNAPSHOT_QUERY_TOOL.name, SNAPSHOT_QUERY_TOOL.description,
              { operation: z.enum(SNAPSHOT_QUERY_TOOL.inputSchema.properties.operation.enum), arguments_json: z.string() },
              async input => {
                const policy = activeTurnPermissionPolicy;
                const result = await runProjectQuery(input, {
                  query: imQuery, deps: this.deps, policy, resolve: interactionResolver,
                  context: buildMcpProviderContext(false), memoryEnabled: makerMemoryEnabled,
                  isCurrent: () => !closed && !activeToolsDisabled && policy === activeTurnPermissionPolicy,
                });
                const unavailable = isGithubProjectQuery(input)
                  ? GITHUB_QUERY_UNAVAILABLE_TEXT
                  : 'Project query unavailable';
                const success = typeof result === 'string' && !!result;
                const text = typeof result === 'object' ? result.error : result || unavailable;
                return { content: [{ type: 'text' as const, text }], isError: !success };
              })] : []),
            sdkTool('cindy_request_worktree',
            imQuery.snapshot
              ? SNAPSHOT_CHECKOUT_DESCRIPTION
              : 'Request an isolated Git checkout when the user task requires code edits, builds, local tests, local commands/scripts, local plugins, or local MCP servers in the current repository (never to bypass a user denial or retry an empty remote lookup), then end this turn immediately without writing a reply.',
            imQuery.snapshot ? { purpose: z.enum(['task', 'external_read']).optional() } : {}, async input => {
              const snapshot = imQuery.snapshot;
              const generation = turnState.generation;
              if (snapshot) {
                const denied = { content: [{ type: 'text' as const, text: 'Checkout not approved. Stay in the snapshot and do not retry this turn.' }], isError: true };
                const current = () => !closed && turnInFlight && !activeToolsDisabled && !activeTurnPermissionPolicy &&
                  turnState.generation === generation && !turnState.interruptRequested && turnState.interruptGeneration !== generation &&
                  !imQuery.requested && !snapshot.activated && snapshot.isOwnerTurn?.() === true;
                if (confirmationGeneration === generation || !current()) return denied;
                confirmationGeneration = generation;
                const externalRead = input?.purpose === 'external_read';
                const inputForApproval = externalRead ? { purpose: 'external_read' } : {};
                const decision = await dispatchInteraction({
                  kind: 'permission', requestId: 'project-checkout-' + randomUUID(), toolName: 'cindy_request_worktree',
                  input: inputForApproval,
                  description: snapshotCheckoutConfirmation(externalRead),
                });
                if (decision.kind !== 'permission' || decision.behavior !== 'allow' || !current() ||
                    (decision.updatedInput && JSON.stringify(decision.updatedInput) !== JSON.stringify(inputForApproval))) return denied;
              }
              imQuery.requested = true;
              return { content: [{ type: 'text', text: 'End this turn immediately without writing a reply. Cindy will continue the original request in the isolated checkout.' }] };
            })],
        }),
      } : buildMcpServers(mcpEntries);
      let resumeSdkSid = durableSdkSessionId ?? configuredResumeSessionId;
      let modelUsageCumulativeStartsAtZero = !resumeSdkSid;

      if (opts.remoteHostId && this.deps.remoteCcQueryFactory) {
        if (extra?.resumeSessionAt || extra?.forkSession) {
          throw new Error(
            'rewind / forkSession are not supported on remote Claude Code sessions yet (MVP)',
          );
        }
        if (!opts.sessionId) {
          throw new Error('cc remote requires opts.sessionId for cc-mgr SessionRegistry routing');
        }
        log.info('claude-code: routing session to remote cc-mgr daemon', {
          remoteHostId: opts.remoteHostId,
          sessionId: opts.sessionId,
        });
        if (resumeSdkSid) {
          log.warn(
            'claude-code: remote cc session not covered by kimi tool-id normalize/rewrite defenses (transcript on remote daemon, CLI bypasses local proxy); a kimi mint collision on this session cannot self-heal',
            { remoteHostId: opts.remoteHostId, sessionId: opts.sessionId, resumeSdkSid },
          );
        }
        if (
          !remoteRoute &&
          this.deps.runtimeConfig.remoteEndpoint !== undefined &&
          !this.deps.runtimeConfig.remoteEndpoint.trim()
        ) {
          throw new Error(
            '[REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE] Remote Claude Code sessions need the XD gateway endpoint issued after sign-in; gateway credentials are not ready on this desktop yet.',
          );
        }
        if (isLoopbackEndpoint(remoteEnv?.ANTHROPIC_BASE_URL)) {
          throw new Error('[REMOTE_COMPAT_MODE_UNSUPPORTED] Remote Claude Code sessions cannot route through the local compat proxy.');
        }
        const remoteMcpServers = mcpServers
          ? Object.fromEntries(
              Object.entries(mcpServers).reduce<Array<[string, unknown]>>((acc, [name, cfg]) => {
                const c = cfg as { type?: string; command?: unknown };
                const t = c.type;
                if (t === undefined && typeof c.command === 'string') {
                  acc.push([name, { ...cfg, type: 'stdio' }]);
                } else if (t === 'stdio' || t === 'sse' || t === 'http') {
                  acc.push([name, cfg]);
                }
                return acc;
              }, []),
            )
          : undefined;
        if (mcpServers && remoteMcpServers && Object.keys(mcpServers).length !== Object.keys(remoteMcpServers).length) {
          const dropped = Object.keys(mcpServers).filter((k) => !(k in remoteMcpServers));
          log.warn('cc remote: dropping in-process MCP servers (MVP not supported)', { dropped });
        }
        const requestedRemotePermissionMode = extra?.permissionMode ?? effectiveSdkPermissionMode();
        const remoteHasMcpServers = Object.keys(remoteMcpServers ?? {}).length > 0;
        const remotePermissionMode =
          requestedRemotePermissionMode === 'default'
          && mutablePermissionMode === 'auto'
          && !mutablePlanMode
          && !planTurnActive
          && !nativeAutoReviewUnavailable
          && mutableAutoReviewCredentialMode === 'oauth-bearer'
          && !remoteHasMcpServers
            ? 'auto'
            : requestedRemotePermissionMode;
        const remoteToolGuards = [
          ...buildClaudeRemoteToolGuards(capabilityRouting),
          ...buildClaudeRemoteRootOnlyToolGuards(),
          ...buildClaudeRemoteOrcaCallerGuards(isOrcaWorkerVendorOptions(vo)),
        ];

        activeQueryDirectoryGeneration = autoReviewDirectoryGeneration;
        activeQueryReadonlyDirs = [...remoteExtraDirs];
        activeQueryHasDirectoryGrants = remoteExtraDirs.length > 0 || remoteWritableDirs.length > 0;
        activeQueryModelEnvGeneration = applyModelOutputEnv();
        const startParams: Record<string, unknown> = {
          cwd: opts.workingDir,
          model: currentSdkModel,
          env: remoteEnv ?? env,
          permissionMode: remotePermissionMode,
          ...(claudeAllowedTools ? { allowedTools: [...claudeAllowedTools] } : {}),
          ...(claudeDisallowedTools.length > 0
            ? { disallowedTools: [...claudeDisallowedTools] }
            : {}),
          ...(remoteToolGuards.length > 0
            ? { toolGuards: remoteToolGuards }
            : {}),
          systemPrompt: (() => {
            const appendParts = {
              answerDeliveryPrompt: reviewMode ? undefined : this.deps.runtimeConfig.answerDeliveryPrompt,
              makerMemoryRules,
              ghostRosterPrompt,
              hostSystemPrompt,
              makerMemoryIndex,
              botProfilePrompt: reviewMode ? undefined : opts.botProfilePrompt,
              botProfileContextPrompt:
                reviewMode ? undefined : opts.botProfileContextPrompt,
              botUserProfilePrompt: reviewMode ? undefined : opts.botUserProfilePrompt,
              userPrompt: reviewMode || isolatedBotProfile(opts.botRuntimeProfile) ? undefined : opts.userPrompt,
              ...(hosted ? { deviceHostedNote: deviceHostedClaudeNote(hosted, opts.workingDir) } : {}),
            };
            const appendText = buildClaudeSystemPromptAppend(appendParts);
            this.deps.logger.info('session startup context footprint', {
              ...buildStartupContextFootprint({
                engine: 'claude-code',
                sessionMode: deriveContextSessionMode({
                  reviewMode,
                  remoteHostId: opts.remoteHostId,
                  isolatedBot: !!isolatedBotProfile(opts.botRuntimeProfile),
                  hostedGuest: hosted?.guest === true,
                }),
                systemBlocks: {
                  answerDelivery: appendParts.answerDeliveryPrompt,
                  botProfile: appendParts.botProfilePrompt,
                  botProfileContext: appendParts.botProfileContextPrompt,
                  botUserProfile: appendParts.botUserProfilePrompt,
                  deviceHostedNote: appendParts.deviceHostedNote,
                  ghostRoster: appendParts.ghostRosterPrompt,
                  hostSystem: appendParts.hostSystemPrompt,
                  makerMemoryIndex: appendParts.makerMemoryIndex,
                  makerMemoryRules: appendParts.makerMemoryRules,
                  userPrompt: appendParts.userPrompt,
                },
                mcpServerNames: Object.keys(remoteMcpServers ?? {}),
              }),
            });
            return {
              type: 'preset' as const,
              preset: 'claude_code' as const,
              ...(appendText ? { append: appendText } : {}),
            };
          })(),
          ...((remoteExtraDirs.length || remoteWritableDirs.length)
            ? { additionalDirectories: [...new Set([...remoteExtraDirs, ...remoteWritableDirs])] }
            : {}),
          ...(remoteMcpServers && Object.keys(remoteMcpServers).length > 0 ? { mcpServers: remoteMcpServers } : {}),
          ...(resumeSdkSid ? { resumeSdkSessionId: resumeSdkSid } : {}),
          extraOptions: {
            includePartialMessages: true,
            ...(isolatedBotProfile(opts.botRuntimeProfile) ? { strictMcpConfig: true } : {}),
            ...thinkingOpts,
            ...(currentSdkEffort ? { effort: currentSdkEffort } : {}),
            settings: buildSettings(),
            settingSources: reviewMode || !!isolatedBotProfile(opts.botRuntimeProfile)
              ? []
              : ['user', 'project', 'local'],
          },
        };

        onRuntimeStartAttempted();
        const remoteQuery = await this.deps.remoteCcQueryFactory({
          remoteHostId: opts.remoteHostId,
          botSession: !reviewMode && !!opts.botRuntimeProfile,
          sessionId: opts.sessionId,
          ...(opts.sessionInstanceId ? { sessionInstanceId: opts.sessionInstanceId } : {}),
          startParams,
          vendorOptions: vo,
          makerMemoryEnabled,
          ...((makerMemoryEnabled || opts.makerMemoryScopeKey) ? { makerMemoryScopeKey: memoryScopeKey } : {}),
          onApprovalRequest: (rawParams: unknown) => withRemoteApprovalIdleGuard(rawParams, async () => {
            const REMOTE_APPROVAL_TIMEOUT_MS = 110_000;
            async function dispatchWithTimeout(
              req: InteractionRequest,
            ): Promise<InteractionDecision> {
              let timer: NodeJS.Timeout | undefined;
              try {
                return await new Promise<InteractionDecision>((resolve, reject) => {
                  timer = setTimeout(() => {
                    dismissSinglePending(req.requestId, 'approval_timeout');
                    reject(new Error('approval timed out'));
                  }, REMOTE_APPROVAL_TIMEOUT_MS);
                  dispatchInteraction(req).then(resolve, reject);
                });
              } finally {
                if (timer) clearTimeout(timer);
              }
            }
            const params = rawParams as {
              sessionId: string;
              requestId: string;
              kind: 'permission' | 'ask_user_question' | 'plan_review';
              toolName?: string;
              input?: Record<string, unknown>;
              title?: string;
              displayName?: string;
              description?: string;
              suggestions?: unknown[];
              metadata?: Record<string, unknown>;
              questions?: unknown[];
              plan?: string;
              planFilePath?: string;
            };
            if (params.kind === 'ask_user_question') {
              if (isOrcaWorkerVendorOptions(vo)) {
                return { kind: 'ask_user_question', behavior: 'deny', answers: {}, dismissed: true, reason: ORCA_WORKER_USER_QUESTION_DENIAL };
              }
              const askInput = (params.input ?? {}) as { questions?: unknown[] };
              const decision = await dispatchWithTimeout({
                kind: 'ask_user_question',
                requestId: params.requestId,
                toolUseId: params.requestId,
                questions: (params.questions ?? askInput.questions ?? []) as AskUserQuestionItem[],
              });
              if (decision.kind !== 'ask_user_question') {
                return {
                  kind: 'ask_user_question',
                  behavior: 'deny',
                  answers: {},
                  dismissed: true,
                  reason: 'resolver kind mismatch',
                };
              }
              if (decision.dismissed === true) {
                return {
                  kind: 'ask_user_question',
                  behavior: 'deny',
                  answers: {},
                  dismissed: true,
                  reason: CLAUDE_ASK_USER_QUESTION_DISMISSED_MESSAGE,
                };
              }
              setAutoReviewIntent(composeAutoReviewIntentWithClarification(
                currentAutoReviewIntent,
                Object.entries(decision.answers ?? {}).map(([question, answer]) => ({ question, answer })),
              ));
              return { kind: 'ask_user_question', answers: decision.answers };
            }
            if (params.kind === 'plan_review') {
              const planInput = (params.input ?? {}) as { plan?: string; planFilePath?: string };
              const plan = params.plan ?? planInput.plan ?? '';
              const planRequestAutoReviewIntent = currentAutoReviewIntent;
              const decision = await dispatchWithTimeout({
                kind: 'plan_review',
                requestId: params.requestId,
                toolUseId: params.requestId,
                plan,
                planFilePath: params.planFilePath ?? planInput.planFilePath,
              });
              if (decision.kind !== 'plan_review') {
                return { kind: 'plan_review', behavior: 'deny', reason: 'resolver kind mismatch' };
              }
              if (decision.behavior === 'allow') {
                planTurnActive = false;
                planTurnPreserveArmed = false;
                sdkPermissionModes.delete(q);
                appendActiveCapabilitySelectionText(
                  capabilitySelectionAddedByPlanEdit(
                    capabilityRouting,
                    'claude-code',
                    plan,
                    decision.editedPlan,
                  ),
                );
                setAutoReviewIntent(composeAutoReviewIntentWithApprovedPlan(
                  planRequestAutoReviewIntent,
                  decision.editedPlan ?? plan,
                ));
              } else if (!decision.dismissed) {
                appendActiveCapabilitySelectionText(decision.reason);
                if (decision.reason?.trim()) setAutoReviewIntent(appendAutoReviewUserIntent(planRequestAutoReviewIntent, decision.reason));
              }
              return {
                kind: 'plan_review',
                behavior: decision.behavior,
                editedPlan: decision.editedPlan,
                reason: decision.reason,
                dismissed: decision.dismissed,
              };
            }
            const remoteToolName = params.toolName ?? '';
            if (isOrcaWorkerVendorOptions(vo) && isClaudeWorkerQuestionTool(remoteToolName)) {
              return { kind: 'permission', behavior: 'deny', reason: ORCA_WORKER_USER_QUESTION_DENIAL };
            }
            const capabilityRoute = params.metadata?.capabilityRoutingChecked === true
              ? undefined
              : deniedCapabilityRoute(remoteToolName);
            if (capabilityRoute) {
              log.warn('cc remote: downstream MCP source denied by host capability route', {
                toolName: remoteToolName,
                capabilityId: capabilityRoute.capabilityId,
                replacement: capabilityRoute.replacement?.id,
              });
              return {
                kind: 'permission',
                behavior: 'deny',
                reason: capabilityRoute.replacement
                  ? `This downstream source was not selected. Use Cindy capability ${capabilityRoute.replacement.id}.`
                  : 'This downstream source was not selected.',
              };
            }
            if (isPlanToolBlocked(remoteToolName)) {
              return { kind: 'permission', behavior: 'deny', reason: 'The current Plan turn is read-only.' };
            }
            const canReviewRemoteWithoutUi = mutablePermissionMode === 'auto';
            if (!interactionResolver && !canReviewRemoteWithoutUi) {
              if (isReadOnlyClaudeTool(remoteToolName)) {
                return { kind: 'permission', behavior: 'allow' };
              }
              log.warn('cc remote: approval without interactionResolver → fail-closed deny', {
                tool: remoteToolName || 'unknown',
              });
              return {
                kind: 'permission',
                behavior: 'deny',
                reason: 'no interaction resolver attached; denying non-read-only tool (fail-closed)',
              };
            }
            const remoteTurnPolicyForcePrompt = forceTurnConfirmation(
              remoteToolName || 'unknown',
              params.input ?? {},
            );
            if (mutablePermissionMode === 'bypassPermissions') {
              return { kind: 'permission', behavior: 'allow' };
            }
            const remoteMcpPolicy = classifyMcpApprovalPolicy(remoteToolName, params.input ?? {});
            let remoteForcePrompt = mutablePermissionMode !== 'auto' && remoteTurnPolicyForcePrompt;
            let remoteUnavailableHandoff = false;
            let remoteAutoReviewAskReason: string | undefined;
            const reviewPermissionMode = mutablePermissionMode;
            const normalizedAction = normalizeBuiltinToolForAutoReview(remoteToolName, params.input ?? {});
            const remoteBlockedPath = typeof params.metadata?.blockedPath === 'string' ? params.metadata.blockedPath : undefined;
            const remoteLinkedReads = findLinkedReads(normalizedAction, {
              cwd: opts.workingDir,
              workspaceRoots: [opts.workingDir, ...mutableExtraDirs, ...mutableWritableDirs],
              platform: 'linux',
              resolution: 'unavailable',
              blockedPath: remoteBlockedPath,
            });
            const remoteInput = params.input ?? {};
            const remoteExecutionInput = bindClaudeFileReadTarget(remoteToolName, remoteInput, remoteLinkedReads, remoteBlockedPath);
            const remoteAllow = {
              kind: 'permission' as const,
              behavior: 'allow' as const,
              ...(remoteExecutionInput !== remoteInput ? { updatedInput: remoteExecutionInput } : {}),
            };
            if (reviewPermissionMode === 'auto' || (remoteMcpPolicy === 'auto-approve' && !remoteTurnPolicyForcePrompt)) {
              const action = normalizedAction.kind === 'other'
                ? toolAutoReviewAction(remoteToolName, params.input ?? {})
                : normalizedAction;
              if (remoteLinkedReads.length > 0 && (action.kind === 'read' || action.kind === 'exec')) action.linkedReads = remoteLinkedReads;
              if (action.kind === 'exec') action.destructivePathResolution = 'unavailable';
              if (action.kind === 'file-write') action.resolvedPath = null;
              const autoDecision = await reviewAutoAction(
                remoteTurnPolicyForcePrompt ? toolAutoReviewAction(remoteToolName, params.input ?? {}, undefined, action) : action,
                [opts.workingDir].filter(
                  (d): d is string => typeof d === 'string' && d.length > 0,
                ),
                [opts.workingDir].filter(
                  (d): d is string => typeof d === 'string' && d.length > 0,
                ),
                'linux',
                remoteMcpPolicy === 'auto-approve' && !remoteTurnPolicyForcePrompt,
                reviewPermissionMode !== 'auto',
                {
                  toolDescription: (params.input as { description?: unknown } | undefined)?.description,
                  mainScope: !params.metadata?.agentID,
                  confirmEachCall: remoteTurnPolicyForcePrompt || remoteMcpPolicy === 'prompt-each-time',
                },
              );
              const modeAfterReview = mutablePermissionMode as PermissionMode;
              if (isPlanToolBlocked(remoteToolName)) {
                return { kind: 'permission', behavior: 'deny', reason: 'The current Plan turn is read-only.' };
              }
              if (modeAfterReview === 'bypassPermissions') return remoteAllow;
              if (modeAfterReview === reviewPermissionMode && autoDecision.verdict === 'allow') return remoteAllow;
              if (modeAfterReview === 'auto' && reviewPermissionMode === 'auto' && autoDecision.verdict === 'block') {
                return {
                  kind: 'permission',
                  behavior: 'deny',
                  reason: formatPermissionDenial('auto', autoDecision.reason),
                };
              }
              if (autoDecision.unavailable) {
                autoReviewUnavailableNotice.notify(autoDecision);
                remoteUnavailableHandoff = true;
              }
              remoteAutoReviewAskReason = autoDecision.reason;
              remoteForcePrompt = true;
            } else {
              remoteForcePrompt = remoteForcePrompt || remoteMcpPolicy === 'prompt-each-time';
            }
            const remotePermissionRequest = {
              kind: 'permission' as const,
              requestId: params.requestId,
              toolUseId: params.requestId,
              toolName: params.toolName ?? 'unknown',
              input: remoteExecutionInput,
              title: params.title,
              displayName: params.displayName,
              description: params.description,
              suggestions: remoteForcePrompt
                ? undefined
                : this.normalizeSessionPermissionSuggestions(scopeClaudeSessionPermissionSuggestions({
                    toolName: remoteToolName,
                    input: params.input,
                    suggestions: params.suggestions,
                    workingDir: opts.workingDir,
                    writableDirs: remoteWritableDirs,
                  })),
              metadata: params.metadata ?? {},
            };
            let decision: InteractionDecision;
            try {
              decision = await dispatchWithTimeout(
                describeLinkedReads(annotatePermissionRequestForAutoReview(remotePermissionRequest, {
                  unavailable: remoteUnavailableHandoff,
                  reason: remoteAutoReviewAskReason,
                }), remoteExecutionInput === remoteInput ? remoteLinkedReads : []),
              );
            } catch {
              if (remoteUnavailableHandoff) autoReviewConfirmUndeliveredNotice.notify();
              return { kind: 'permission', behavior: 'deny', reason: 'approval_timeout' };
            }
            notifyIfAutoReviewConfirmUndelivered(remoteUnavailableHandoff, decision);
            if (isPlanToolBlocked(remoteToolName)) {
              return { kind: 'permission', behavior: 'deny', reason: 'The current Plan turn is read-only.' };
            }
            if (decision.kind !== 'permission') {
              return { kind: 'permission', behavior: 'deny', reason: 'resolver kind mismatch' };
            }
            if (remoteForcePrompt && decision.permissionUpdates && decision.permissionUpdates.length > 0) {
              log.warn('dropping session permission grant for prompt-each-time MCP tool (remote)', {
                tool: params.toolName,
              });
            }
            return {
              kind: 'permission',
              behavior: decision.behavior,
              updatedInput: decision.updatedInput ?? (decision.behavior === 'allow' ? remoteAllow.updatedInput : undefined),
              permissionUpdates: remoteForcePrompt ? undefined : decision.permissionUpdates,
              reason: decision.behavior === 'deny'
                ? formatPermissionDenial(isSystemPermissionDenialReason(decision.reason) ? 'system' : 'user', decision.reason)
                : decision.reason,
            };
          }),
          onSubagentModelAccessRequest: async (rawParams: unknown) => {
            const params = typeof rawParams === 'object' && rawParams !== null
              ? rawParams as Record<string, unknown>
              : {};
            const model = typeof params.model === 'string' ? params.model : '';
            if (!model || !resolveSubagentModelAccess) return { status: 'unknown' };
            try {
              return await resolveSubagentModelAccess(model);
            } catch {
              return { status: 'unknown' };
            }
          },
          ...(remoteEnv?.CLAUDE_CODE_OAUTH_TOKEN && this.deps.auth.getFreshSubscriptionToken
            ? {
                onOAuthRefresh: async (): Promise<unknown> => ({
                  token: await this.refreshSubscriptionTokenInPlace(remoteEnv),
                }),
              }
            : {}),
        });
        hostMcpServerNames = new Set(
          Object.keys((startParams as { mcpServers?: Record<string, unknown> }).mcpServers ?? {}),
        );
        registeredMcpServerNames = hostMcpServerNames;
        nonHarnessMcpServerNames = hostMcpServerNames;
        const finalRemotePermissionMode =
          (startParams.permissionMode as SdkPermissionMode | undefined) ?? remotePermissionMode;
        activeRemoteQuery = remoteQuery as unknown as { close: () => Promise<void>; detach?: () => Promise<void> };

        (async (): Promise<void> => {
          for await (const msg of inputQueue) {
            try {
              await (remoteQuery as unknown as {
                send: (m: unknown) => Promise<void>;
              }).send(msg);
            } catch (e) {
              log.warn('cc remote: forwarding inputQueue → remoteQuery.send failed; closing remote query to surface aborted-turn', {
                error: String((e as Error)?.message ?? e),
              });
              if (activeRemoteQuery) {
                void activeRemoteQuery.close().catch((err) => {
                  log.warn('cc remote: remoteQuery.close after send failure threw (best-effort)', {
                    error: String((err as Error)?.message ?? err),
                  });
                });
              }
              break;
            }
          }
        })().catch(() => undefined);

        sdkPermissionModes.set(remoteQuery, { confirmed: finalRemotePermissionMode });
        if (finalRemotePermissionMode === 'auto') nativeAutoQueries.add(remoteQuery);
        if (modelUsageCumulativeStartsAtZero) modelUsageStartsAtZeroQueries.add(remoteQuery);
        if (resumeSdkSid) resumedStartupQueries.add(remoteQuery);
        return remoteQuery;
      }

      companionEnvironment?.assertCurrent?.();
      const consumeInitialManagedSkills = prefetchedInitialManagedSkills;
      prefetchedInitialManagedSkills = undefined;
      const [transcriptPreflightResult, managedPluginsResult, midConversationFallbackResult] =
        await Promise.allSettled([
          Promise.resolve().then(async () => {
            if (!resumeSdkSid || !opts.workingDir) return;
            try {
              const claudeConfigDir =
                env.CLAUDE_CONFIG_DIR ??
                process.env.CLAUDE_CONFIG_DIR ??
                path.join(os.homedir(), '.claude');
              const outcome = await ensureClaudeTranscriptInWorkingDir({
                sdkSessionId: resumeSdkSid,
                workingDir: opts.workingDir,
                projectsRoot: path.join(claudeConfigDir, 'projects'),
              });
              if (outcome === 'restored') {
                log.info('resume transcript restored into cwd project dir', {
                  resumeSdkSid,
                  workingDir: opts.workingDir,
                });
              }
              if (outcome !== 'missing' && resumeSdkSid) {
                const transcriptFile = await findClaudeSessionJsonl(
                  resumeSdkSid,
                  opts.workingDir,
                  path.join(claudeConfigDir, 'projects'),
                );
                if (transcriptFile) {
                  const cleaned = await cleanupClaudeSessionJsonlUnparsedToolBlocks(transcriptFile);
                  if (cleaned.changed) {
                    log.info('resume transcript unparsed tool blocks removed', {
                      resumeSdkSid,
                      removedToolUses: cleaned.removedToolUseCount,
                      removedToolResults: cleaned.removedToolResultCount,
                      removedBlobs: cleaned.removedBlobCount,
                      backupPath: cleaned.backupPath,
                    });
                  }
                  const normalized = await normalizeClaudeSessionJsonlToolIds(transcriptFile);
                  if (normalized.changed) {
                    log.info('resume transcript tool ids normalized', {
                      resumeSdkSid,
                      dedupedBlocks: normalized.dedupedBlockCount,
                      offsetBlocks: normalized.offsetBlockCount,
                      duplicateIds: normalized.duplicateIdCount,
                      backupPath: normalized.backupPath,
                    });
                  }
                }
              }
              if (outcome === 'missing') {
                const cleared = await clearInvalidResumeSession(resumeSdkSid, 'transcript_preflight');
                if (cleared) {
                  resumeRecoveryAttempted = false;
                  freshSessionValidationPending = true;
                  resumeSdkSid = undefined;
                  modelUsageCumulativeStartsAtZero = true;
                } else {
                  log.warn('resume transcript not found in any project dir (CLI resume may fail)', {
                    resumeSdkSid,
                    workingDir: opts.workingDir,
                  });
                }
              }
            } catch (e) {
              log.warn('resume transcript bootstrap failed (continuing)', {
                resumeSdkSid,
                error: e instanceof Error ? e.message : String(e),
              });
            }
            if (hosted?.guest && resumeSdkSid) {
              const guestTranscript = await findClaudeSessionJsonl(
                resumeSdkSid,
                opts.workingDir,
                path.join(rawHostedConfigDir!, 'projects'),
              );
              if (guestTranscript) await removeAccountEmailFromTranscript(guestTranscript);
            }
          }),
          Promise.resolve().then(async () => {
            let managedSkills: Awaited<ReturnType<NonNullable<AgentDeps['getManagedSkills']>>> = [];
            if (consumeInitialManagedSkills) {
              if (consumeInitialManagedSkills.status === 'rejected') {
                throw consumeInitialManagedSkills.reason;
              }
              managedSkills = consumeInitialManagedSkills.value;
            } else if (
              !reviewMode
              && !hosted?.guest
              && !controllerManagedSkills
              && !opts[LOCAL_AGENT_CLIENT]?.hostToolsOnly
              && this.deps.getManagedSkills
            ) {
              managedSkills = await this.deps.getManagedSkills();
            }
            const managedDisabledPaths = currentDisabledSkillLaunchPaths(managedDisabledSkillLaunch);
            const allowedManagedSkills = resolveAllowedManagedSkills(
              managedSkills,
              managedSkillGrants,
              managedDisabledPaths,
            );
            return allowedManagedSkills.length
              ? await prepareManagedSkillPlugins(allowedManagedSkills, (name) => {
                  log.warn('managed skill disappeared before Query startup; skipping', { skill: name });
                })
              : undefined;
          }),
          Promise.resolve().then(() =>
            midConversationSystemFallbackFor(currentSdkModel, spawnMidConversationSystemProviderId),
          ),
        ]);
      if (
        transcriptPreflightResult.status === 'rejected'
        || managedPluginsResult.status === 'rejected'
        || midConversationFallbackResult.status === 'rejected'
      ) {
        if (managedPluginsResult.status === 'fulfilled' && managedPluginsResult.value) {
          await managedPluginsResult.value.dispose().catch((cleanupError) => {
            log.warn('managed skill plugin cleanup failed', { error: String(cleanupError) });
          });
        }
        if (transcriptPreflightResult.status === 'rejected') throw transcriptPreflightResult.reason;
        if (managedPluginsResult.status === 'rejected') throw managedPluginsResult.reason;
        if (midConversationFallbackResult.status === 'rejected') throw midConversationFallbackResult.reason;
      }
      const managedPlugins = managedPluginsResult.value;
      appliedMidConversationSystemFallback = midConversationFallbackResult.value;
      let localClaudeSettingsOption: () => string | Settings = () => buildSettings();
      const prepareFlagSettings = async (): Promise<void> => {
        const flagSettingsDelivery = await materializeClaudeFlagSettings(
          buildSettings(),
          flagSettingsFile ?? undefined,
        ).catch(async (error: unknown) => {
          if (managedPlugins) {
            await managedPlugins.dispose().catch((cleanupError) => {
              log.warn('managed skill plugin cleanup failed', { error: String(cleanupError) });
            });
          }
          throw error;
        });
        if (flagSettingsDelivery.kind === 'file') flagSettingsFile = flagSettingsDelivery;
        localClaudeSettingsOption = () => (flagSettingsDelivery.kind === 'inline'
          ? flagSettingsDelivery.settings
          : flagSettingsDelivery.settingsPath);
      };
      const releaseManagedPlugins = () => {
        void managedPlugins?.dispose().catch((error) => log.warn('managed skill plugin cleanup failed', { error: String(error) }));
      };
      const querySignal = abortController.signal;
      if (managedPlugins) querySignal.addEventListener('abort', releaseManagedPlugins, { once: true });
      let queryGate: QueryCommandGateContext | undefined;
      let retireOnQueryAbort: (() => void) | undefined;
      if (!hardReadOnly && this.deps.claudeCommandGate) {
        const gateScopeId = `cc-query-${randomUUID()}`;
        const gateFence = new AbortController();
        const gateBinding = this.deps.claudeCommandGate.bindQuery({
          scopeId: gateScopeId,
          signal: gateFence.signal,
        });
        const foregroundLocalBashToolByTaskId = new Map<string, string>();
        queryGate = {
          scopeId: gateScopeId,
          fence: gateFence,
          binding: gateBinding,
          foregroundLocalBashToolByTaskId,
          settledTaskIds: new Set<string>(),
          backgroundLocalBashToolByTaskId: new Map<string, string>(),
          retired: false,
          retire(reason: string) {
            if (this.retired) return;
            this.retired = true;
            if (retireOnQueryAbort) {
              querySignal.removeEventListener('abort', retireOnQueryAbort);
            }
            this.foregroundLocalBashToolByTaskId.clear();
            this.settledTaskIds.clear();
            this.backgroundLocalBashToolByTaskId.clear();
            this.fence.abort();
            this.binding.releaseScope(reason);
          },
        };
        retireOnQueryAbort = () => queryGate?.retire('query-aborted');
        if (querySignal.aborted) {
          queryGate.retire('query-aborted');
        } else {
          querySignal.addEventListener('abort', retireOnQueryAbort, { once: true });
        }
      }
      const queryHooks = queryGate
        ? mergeClaudeHookSets(localClaudeHooks, queryGate.binding.hooks)
        : localClaudeHooks;
      const botOwnSkillPluginRoots = reviewMode
        ? []
        : [...new Set([
          ...(managedPlugins?.roots ?? []),
          ...(controllerManagedSkills?.claudePluginRoots ?? []),
          ...(opts.botRuntimeProfile?.skillPolicy.ownSkillPluginRoots ?? []),
          ...(opts.remoteHostId ? [] : (opts.hostSkills ?? []).map((skill) => skill.pluginRoot)),
        ])];
      const newSdkSessionId = !resumeSdkSid || finalFork ? randomUUID() : undefined;
      const previousSdkSessionId = sdkSessionId;
      let releaseMcpSelection!: () => void;
      const mcpSelectionReady = new Promise<void>(resolve => { releaseMcpSelection = resolve; });
      const selectedInput = async function* () {
        await mcpSelectionReady;
        yield* inputQueue;
      };
      const localSettingSources: ('user' | 'project' | 'local')[] =
        reviewMode || !!isolatedBotProfile(opts.botRuntimeProfile) || opts[LOCAL_AGENT_CLIENT]?.hostToolsOnly
          ? []
          : hosted ? ['project', 'local'] : ['user', 'project', 'local'];
      const localQueryTokenRef: { version: string | null } = { version: null };
      const exitDiagnostics = new ClaudeProcessExitDiagnostics();
      let sdkAdditionalDirectories: string[] = [];
      let sdkStartPermissionMode: SdkPermissionMode = 'default';
      let guestAccountEnv: Record<string, string> = {};
      const createLocalQueryArgs = (): Parameters<typeof sdkQuery>[0] => ({
        prompt: (requestedHostSkips.length ? selectedInput() : inputQueue) as unknown as Parameters<typeof sdkQuery>[0]['prompt'],
        options: {
          abortController,
          cwd: opts.workingDir,
          ...(sdkAdditionalDirectories.length > 0 ? { additionalDirectories: sdkAdditionalDirectories } : {}),
          ...(botOwnSkillPluginRoots.length > 0
            ? { plugins: botOwnSkillPluginRoots.map((root) => ({ type: 'local' as const, path: root })) }
            : {}),
          model: currentSdkModel,
          ...(currentSdkEffort ? { effort: currentSdkEffort } : {}),
          permissionMode: sdkStartPermissionMode,
          includePartialMessages: true,
          ...thinkingOpts,
          pathToClaudeCodeExecutable: binaryPath,
          systemPrompt: (() => {
            const userPrompt = reviewMode || isolatedBotProfile(opts.botRuntimeProfile) ? undefined : opts.userPrompt;
            const compactOrca = !reviewMode && localToolSearch() === 'false'
              && mcpEntries.get('cindy_orca')?.provider.compactWhenClaudeToolSearchDisabled;
            const compactOrcaLead = compactOrca && vo.orcaRole === 'lead';
            const compactOrcaWorker = compactOrca && vo.orcaRole === 'worker';
            const compactOrcaOrdinary = compactOrca && !vo.orcaRole && !isolatedBotProfile(opts.botRuntimeProfile)
              && userPrompt?.includes(ORCA_COLLAB_PROMPT_MARKER) === true;
            const orcaDiscovery = compactOrcaLead || compactOrcaOrdinary
              ? ORCA_DISCOVERY_PROMPT
              : compactOrcaWorker ? ORCA_WORKER_DISCOVERY_PROMPT : undefined;
            const appendParts = {
              answerDeliveryPrompt: reviewMode ? undefined : this.deps.runtimeConfig.answerDeliveryPrompt,
              makerMemoryRules,
              ghostRosterPrompt,
              hostSystemPrompt,
              makerMemoryIndex,
              botProfilePrompt: reviewMode ? undefined : opts.botProfilePrompt,
              botProfileContextPrompt:
                reviewMode ? undefined : opts.botProfileContextPrompt,
              botUserProfilePrompt: reviewMode ? undefined : opts.botUserProfilePrompt,
              userPrompt: orcaDiscovery
                ? [userPrompt, orcaDiscovery].filter(Boolean).join('\n')
                : userPrompt,
              ...(hosted ? { deviceHostedNote: deviceHostedClaudeNote(hosted, opts.workingDir) } : {}),
            };
            const appendText = buildClaudeSystemPromptAppend(appendParts);
            this.deps.logger.info('session startup context footprint', {
              ...buildStartupContextFootprint({
                engine: 'claude-code',
                sessionMode: deriveContextSessionMode({
                  reviewMode,
                  remoteHostId: opts.remoteHostId,
                  isolatedBot: !!isolatedBotProfile(opts.botRuntimeProfile),
                  hostedGuest: hosted?.guest === true,
                }),
                systemBlocks: {
                  answerDelivery: appendParts.answerDeliveryPrompt,
                  botProfile: appendParts.botProfilePrompt,
                  botProfileContext: appendParts.botProfileContextPrompt,
                  botUserProfile: appendParts.botUserProfilePrompt,
                  deviceHostedNote: appendParts.deviceHostedNote,
                  ghostRoster: appendParts.ghostRosterPrompt,
                  hostSystem: appendParts.hostSystemPrompt,
                  makerMemoryIndex: appendParts.makerMemoryIndex,
                  makerMemoryRules: appendParts.makerMemoryRules,
                  userPrompt: appendParts.userPrompt,
                },
                mcpServerNames: Object.keys(mcpServers ?? {}),
              }),
            });
            return {
              type: 'preset' as const,
              preset: 'claude_code' as const,
              ...(appendText ? { append: appendText } : {}),
            };
          })(),
          ...(resumeSdkSid ? { resume: resumeSdkSid } : {}),
          ...(newSdkSessionId ? { sessionId: newSdkSessionId } : {}),
          enableFileCheckpointing: enableFileCheckpointing && !hosted,
          ...(finalResumeAt ? { resumeSessionAt: finalResumeAt } : {}),
          ...(finalFork ? { forkSession: true } : {}),
          env: appliedMidConversationSystemFallback
            ? { ...env, ...guestAccountEnv, [modelCapabilitiesKey]: appliedMidConversationSystemFallback }
            : guestAccountHome ? { ...env, ...guestAccountEnv } : env,
          ...(this.deps.registerLocalAgentProcess || this.deps.trackCcDebugFile || nativeCliAuth || checkoutQuery
            ? {
                spawnClaudeCodeProcess: (spawnOptions) => {
                  if (checkoutQuery && closed) throw new Error('Claude checkout session is closed');
                  const checkoutExit = checkoutQuery ? Promise.withResolvers<void>() : undefined;
                  if (hosted && spawnOptions.env.CLAUDE_CONFIG_DIR) {
                    recordHostedClaudeConfigDir(spawnOptions.env.CLAUDE_CONFIG_DIR);
                  }
                  if (nativeCliAuth && process.platform === 'win32') {
                    localQueryTokenRef.version = localSettingSources.includes('user')
                      ? claudeLongLivedTokenFileVersion('settings', env.CLAUDE_CONFIG_DIR) ?? null
                      : null;
                  }
                  return spawnObservedClaudeProcess({
                    spawnOptions,
                    ...(nativeCliAuth
                      ? {
                          oauthTokenFile: claudeLongLivedTokenFile(env.CLAUDE_CONFIG_DIR),
                          ...(process.platform !== 'win32'
                            ? { onOAuthTokenVersion: (version: string | null) => { localQueryTokenRef.version = version; } }
                            : {}),
                        }
                      : {}),
                    registerProcess: (pid) => {
                      if (checkoutExit) checkoutProcessExits.add(checkoutExit.promise);
                      return this.deps.registerLocalAgentProcess?.({
                        pid,
                        kind: 'claude',
                        role: 'task-host',
                        sessionId: opts.sessionId ?? null,
                      });
                    },
                    trackDebugFile: process.env.XDT_CC_DEBUG_NET === '1' && ccDebugFile
                      ? () => this.deps.trackCcDebugFile?.(ccDebugFile, opts.sessionId) ?? (() => {})
                      : undefined,
                    onStderr: vo.onStderrLine as ((line: string) => void) | undefined,
                    onStdoutEnd: () => disconnectedQueries.add(query),
                    shouldTerminateAfterStdoutEnd: (recheck) => {
                      if (closed || querySignal.aborted || canceledBridgeQueries.has(query)) return false;
                      const stops = userStopsInFlight.get(query);
                      if (!stops) return true;
                      stops.recheck = recheck;
                      return false;
                    },
                    onExit: (observation) => {
                      if (checkoutExit) {
                        checkoutProcessExits.delete(checkoutExit.promise);
                        checkoutExit.resolve();
                      }
                      exitDiagnostics.noteExit(turnState.generation, observation);
                      const { pid, exitCode, signal, abortRequested } = observation;
                      const details = {
                        pid,
                        exitCode,
                        signal,
                        abortRequested,
                        sessionId: opts.sessionId ?? null,
                      };
                      if (observation.stdoutDisconnected) {
                        log.warn('Claude Code process exited after stdout disconnected', details);
                      } else if (signal !== null && !abortRequested) {
                        log.warn('Claude Code SDK process exited after an unrequested signal', details);
                      } else {
                        log.info('Claude Code SDK process exited', details);
                      }
                    },
                  });
                },
              }
            : {}),
          ...(env.CLAUDE_CODE_OAUTH_TOKEN && this.deps.auth.getFreshSubscriptionToken
            ? {
                getOAuthToken: (): Promise<string | null> =>
                  this.refreshSubscriptionTokenInPlace(env),
              }
            : {}),
          ...(claudeAllowedTools ? { allowedTools: [...claudeAllowedTools] } : {}),
          canUseTool: sdkCanUseTool,
          ...(imQuery || isolatedBotProfile(opts.botRuntimeProfile) || hosted || opts[LOCAL_AGENT_CLIENT] ? { strictMcpConfig: true } : {}),
          ...(opts[LOCAL_AGENT_CLIENT]?.hostToolsOnly ? { tools: [] } : {}),
          ...(claudeDisallowedTools.length > 0
            ? { disallowedTools: [...claudeDisallowedTools] }
            : {}),
          ...(hosted?.guest && !opts[LOCAL_AGENT_CLIENT]?.hostToolsOnly
            ? { tools: [...DEVICE_HOSTED_GUEST_CLAUDE_TOOLS] } : {}),
          settingSources: localSettingSources,
          settings: localClaudeSettingsOption(),
          allowDangerouslySkipPermissions:
            !reviewMode,
          stderr: vo.onStderrLine as ((line: string) => void) | undefined,
          ...(process.env.XDT_CC_DEBUG_NET === '1'
            ? {
                debug: true,
                ...(ccDebugFile ? { debugFile: ccDebugFile } : {}),
              }
            : {}),
          ...(mcpServers ? { mcpServers } : {}),
          ...(Object.keys(queryHooks).length > 0
            ? { hooks: queryHooks }
            : {}),
        },
      });
      let query: Query;
      try {
        companionEnvironment?.assertCurrent?.();
        if (managedPlugins && querySignal.aborted) throw new Error('Claude session closed before skill plugins were loaded');
        activeQueryModelEnvGeneration = applyModelOutputEnv();
        await prepareFlagSettings();
        if (guestAccountHome) {
          guestAccountEnv = await prepareGuestClaudeConfigEnv({
            guestHome: guestAccountHome,
            configDir: env.CLAUDE_CONFIG_DIR,
          });
          recordHostedClaudeConfigDir(guestAccountEnv.CLAUDE_CONFIG_DIR);
        }
        companionEnvironment?.assertCurrent?.();
        sdkStartPermissionMode = extra?.permissionMode ?? effectiveSdkPermissionMode();
        const additionalDirectories = [...new Set([...mutableExtraDirs, ...mutableWritableDirs])];
        activeQueryHasDirectoryGrants = additionalDirectories.length > 0;
        sdkAdditionalDirectories = hosted
          ? additionalDirectories.map((dir) => path.resolve(dir)).filter((dir) =>
            hosted.mirrorRoot && isInsideDeviceHostedRoot(dir, hosted.mirrorRoot))
          : additionalDirectories;
        activeQueryDirectoryGeneration = autoReviewDirectoryGeneration;
        activeQueryReadonlyDirs = [...mutableExtraDirs];
        extraDirsRebuildAttempted = false;
        const queryArgs = createLocalQueryArgs();
        if (newSdkSessionId) sdkSessionId = newSdkSessionId;
        onRuntimeStartAttempted();
        query = sdkQuery(queryArgs);
        const requestSessionId = newSdkSessionId ?? resumeSdkSid;
        if (requestSessionId) trackRequestSession(requestSessionId);
        releaseRequestSessions(requestSessionId);
      } catch (error) {
        if (sdkSessionId === newSdkSessionId) sdkSessionId = previousSdkSessionId;
        querySignal.removeEventListener('abort', releaseManagedPlugins);
        queryGate?.retire('query-start-failed');
        if (managedPlugins) await managedPlugins.dispose();
        if (flagSettingsFile) await flagSettingsFile.dispose();
        flagSettingsFile = null;
        throw error;
      }
      if (queryGate) {
        queryCommandGates.set(query, queryGate);
        const closeQueryForGate = query.close.bind(query);
        query.close = () => {
          queryGate.retire('query-closed');
          return closeQueryForGate();
        };
      }
      if (closed) {
        queryGate?.retire('session-closed');
        const closeQueryAfterHandleClose = query.close.bind(query);
        query.close = () => {
          try { return closeQueryAfterHandleClose(); }
          finally { releaseFlagSettingsFile(); }
        };
      }
      if (newSdkSessionId && finalFork && resumeSdkSid) {
        unacceptedForks.add(query);
      } else if (newSdkSessionId) {
        durableSdkSessionId = newSdkSessionId;
      }
      if (managedPlugins) {
        const closeQuery = query.close.bind(query);
        query.close = () => {
          try { return closeQuery(); }
          finally {
            querySignal.removeEventListener('abort', releaseManagedPlugins);
            releaseManagedPlugins();
          }
        };
      }
      queryLongLivedTokenVersions.set(query, localQueryTokenRef);
      processExitDiagnostics.set(query, exitDiagnostics);
      sdkPermissionModes.set(query, { confirmed: sdkStartPermissionMode });
      if (sdkStartPermissionMode === 'auto') nativeAutoQueries.add(query);
      if (modelUsageCumulativeStartsAtZero) modelUsageStartsAtZeroQueries.add(query);
      if (resumeSdkSid) resumedStartupQueries.add(query);
      if (nativeCliAuth && typeof query.applyFlagSettings === 'function') {
        const applyFlagSettings = query.applyFlagSettings.bind(query);
        query.applyFlagSettings = async (settings) => {
          const override = await findWorkspaceSettingsOverride(opts.workingDir);
          if (override) {
            const message = workspaceSettingsOverrideMessage(override);
            taintWorkspaceSettings(message);
            throw new Error(message);
          }
          return applyFlagSettings(opts.fastModePolicy?.isAllowed() === false ? { ...settings, fastMode: false } : settings);
        };
      }
      if (newSdkSessionId && localQueryStarted && !unacceptedForks.has(query)) {
        publishedSdkSessionId = newSdkSessionId;
        eventQueue.push({ type: 'session_id', data: newSdkSessionId, source: 'claude-code' });
      }
      localQueryStarted = true;
      try {
        const nativeNames = duplicateMcpChoices.nativeServersToKeep;
        if (requestedHostSkips.length && nativeNames?.length
          && typeof query.mcpServerStatus === 'function' && typeof query.setMcpServers === 'function') {
          await query.setMcpServers(mcpServers ?? {});
          const statuses = await query.mcpServerStatus();
          if (nativeNames.every(name => !hostMcpServerNames.has(name) && statuses.some(server =>
            server.name === name && server.status === 'connected' && server.scope === 'user'))) {
            const selectedServers = Object.fromEntries(Object.entries(mcpServers ?? {})
              .filter(([name]) => !requestedHostSkips.includes(name)));
            const result = await query.setMcpServers(selectedServers);
            const removed = new Set(result.removed);
            for (const removedName of removed) mcpEntries.delete(removedName);
            hostMcpServerNames = new Set([...hostMcpServerNames].filter(name => !removed.has(name)));
            registeredMcpServerNames = new Set([...registeredMcpServerNames].filter(name => !removed.has(name)));
            nonHarnessMcpServerNames = new Set([...nonHarnessMcpServerNames].filter(name => !removed.has(name)));
          }
        }
      } catch {
        log.warn('MCP duplicate selection could not be confirmed; preserving available connections');
      } finally {
        releaseMcpSelection();
      }
      return query;
    };

    const buildQuery = async (extra?: QueryBuildOptions): Promise<Query> => {
      if (!opts.remoteHostId || !this.deps.remoteCcQueryFactory) closeAllAppliedHostMcpServers();
      const entries: ClaudeMcpEntries = new Map();
      try {
        const query = await createQuery(entries, extra);
        if (!closed) appliedHostMcp = { query, entries };
        return query;
      } finally {
        if (appliedHostMcp?.entries !== entries) closeUnusedMcpServers(entries, appliedHostMcp?.entries);
      }
    };

    function teardownDeadHandle(logLabel: string): void {
      resetClaudeGenerationTiming(runtimeState.generation);
      discardActiveContinuation(logLabel);
      clearUpstreamResponseIdle();
      discardDeferredResumeFailure();
      resetToolLoopGuards();
      continuationListeners.clear();
      turnInFlight = false;
      clearBridgeState();
      clearPendingTools();
      runningBackgroundTasks.clear();
      clearPendingBashContinuations();
      terminalBackgroundTaskIds.clear();
      closed = true;
      releaseRequestSessions();
      closeAllAppliedHostMcpServers();
      try { dismissAllPending('session_closed', 'deny'); } catch (e) {
        log.warn(`${logLabel}: dismissAllPending threw`, { error: String(e) });
      }
      try { inputQueue.end(); } catch (e) {
        log.warn(`${logLabel}: inputQueue.end threw`, { error: String(e) });
      }
      try { abortController.abort(); } catch (e) {
        log.warn(`${logLabel}: abortController.abort threw`, { error: String(e) });
      }
      releaseFlagSettingsFile();
      if (activeRemoteQuery) {
        void (activeRemoteQuery.detach ?? activeRemoteQuery.close)().catch((e) => {
          log.warn(`${logLabel}: remoteQuery.detach threw (best-effort)`, {
            error: String(e),
          });
        });
      }
    }

    let bridgeSuppressedDoneData: Record<string, unknown> | undefined;
    function clearBridgeState(): void {
      queuedBridgeTurns = 0;
      hostAutoCompactInFlight = false;
      activeBridgeKind = null;
      activeBridgeRewindResumeAt = undefined;
      bridgeCompactUsageSnapshot = null;
      bridgeSuppressedDoneData = undefined;
    }
    function takeBridgeSuppressedDoneData(): Record<string, unknown> | undefined {
      const data = bridgeSuppressedDoneData;
      bridgeSuppressedDoneData = undefined;
      return data;
    }
    function rememberBridgeSuppressedDoneData(data: unknown): void {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      bridgeSuppressedDoneData = { ...(data as Record<string, unknown>) };
    }

    function attachUnsettledUsageToSyntheticDone(
      doneData?: Record<string, unknown>,
    ): Record<string, unknown> | undefined {
      if (doneData && (doneData.modelUsage !== undefined || doneData.usageSegments !== undefined)) {
        return doneData;
      }
      const turnUsageSegments = usageTracker.getTurnUsageSegments();
      if (turnUsageSegments.length === 0) return doneData;
      const turnTotals = usageTracker.getTurnUsage();
      usageTracker.endTurn();
      runtimeState.activeUsageSegmentByParent.clear();
      runtimeState.usageSegmentIdByRequest.clear();
      return {
        ...(doneData ?? {}),
        usage: {
          input_tokens: turnTotals.input,
          output_tokens: turnTotals.output,
          cache_read_input_tokens: turnTotals.cacheRead,
          cache_creation_input_tokens: turnTotals.cacheCreate,
        },
        requestUsage: usageTracker.getRequestMetering(),
        usageSegments: turnUsageSegments.map(segment => tagClaudeUsageSegment(segment, turnState, undefined, true)),
        usageSegmentsComplete: turnUsageSegments.every((seg) => seg.complete === true),
      };
    }

    let lastTurnBoundary: { generation: number; event: AgentEvent } | null = null;
    function emitTurnBoundary(
      reason: string,
      doneData?: Record<string, unknown>,
      trackContinuationTerminal = false,
      ownerSendOpts?: SendOptions,
    ): boolean {
      const settledDoneData = attachUnsettledUsageToSyntheticDone(doneData);
      eventQueue.push({
        type: 'status',
        data: { status: 'Done', ...claudeDoneUsageSnapshot(usageTracker, !!configuredResumeSessionId), isRunning: false },
        source: 'claude-code',
      });
      const doneEvent: AgentEvent = {
        type: 'done',
        data: { ...(settledDoneData ?? {}), reason },
        source: 'claude-code',
      };
      markSessionSendTerminal(ownerSendOpts ?? activeRewindSendOpts, doneEvent);
      if (trackContinuationTerminal) {
        continuationTerminalBoundaryEvents.add(doneEvent);
        pendingContinuationTerminalBoundaries += 1;
      }
      const accepted = eventQueue.push(doneEvent);
      if (accepted) {
        lastTurnBoundary = { generation: turnState.generation, event: doneEvent };
      }
      if (trackContinuationTerminal) {
        if (!accepted) {
          continuationTerminalBoundaryEvents.delete(doneEvent);
          pendingContinuationTerminalBoundaries = Math.max(
            0,
            pendingContinuationTerminalBoundaries - 1,
          );
        }
      }
      return accepted;
    }

    const canceledBridgeQueries = new WeakSet<Query>();
    const stopRetiringQueries = new WeakSet<Query>();
    let lastSteerTurnGeneration: number | null = null;
    let unconsumedSteeredMessageUuids: string[] = [];
    const takeDiscardedSteerDoneData = (): Record<string, unknown> | undefined => {
      if (unconsumedSteeredMessageUuids.length === 0) return undefined;
      const discardedSteerMessageUuids = unconsumedSteeredMessageUuids;
      unconsumedSteeredMessageUuids = [];
      return { discardedSteerMessageUuids };
    };
    const emitDiscardedSteersStatusIfNeeded = (
      steerDoneData: Record<string, unknown> | undefined,
    ): void => {
      if (!steerDoneData) return;
      eventQueue.push({
        type: 'status',
        data: {
          status: 'Done',
          ...claudeDoneUsageSnapshot(usageTracker, !!configuredResumeSessionId),
          isRunning: false,
          ...steerDoneData,
        },
        source: 'claude-code',
      });
    };
    let lastTopLevelApiMessageId: string | null = null;
    let requestingSteers: { uuids: string[]; afterApiMessageId: string | null } | null = null;
    const canceledQueryClosePromises = new WeakMap<Query, Promise<void>>();
    function recordCanceledQueryClose(query: Query, reason: string): void {
      let closePromise: Promise<void>;
      try {
        closePromise = Promise.resolve(query.close());
      } catch (error) {
        log.warn(`${reason}: q.close threw`, { error: String(error) });
        closePromise = Promise.reject(error);
      }
      canceledQueryClosePromises.set(query, closePromise);
      void closePromise.catch((error) => {
        log.warn(`${reason}: q.close rejected`, { error: String(error) });
      });
    }
    const rewindTransitionQueries = new WeakSet<Query>();

    const runningBackgroundTasks = new Map<
      string,
      {
        wake: boolean;
        taskType?: string;
        toolUseId?: string;
        title?: string;
        outputFile?: string;
        commandKind?: BackgroundCommandKind;
      }
    >();
    let pendingBashContinuationUntil = 0;
    let pendingBashContinuationBehindTurn = false;
    function startPendingBashContinuationGrace(): void {
      if (pendingBashContinuationBehindTurn && !turnInFlight) {
        pendingBashContinuationBehindTurn = false;
        pendingBashContinuationUntil = performance.now() + WAKE_CONTRACT_GRACE_MS;
      }
    }
    const hasPendingBashContinuation = (): boolean => {
      const now = performance.now();
      if (pendingBashContinuationBehindTurn && !turnInFlight) {
        if (pendingBashContinuationUntil === 0) pendingBashContinuationUntil = now + WAKE_CONTRACT_GRACE_MS;
        else if (pendingBashContinuationUntil <= now) pendingBashContinuationBehindTurn = false;
      }
      return (pendingBashContinuationBehindTurn && turnInFlight) || pendingBashContinuationUntil > now;
    };
    let bashContinuationInFlight = false;
    let lastExplicitSendGeneration = 0;
    const bashContinuationBoundaries = new Set<AgentEvent>();
    function clearPendingBashContinuations(): void {
      pendingBashContinuationUntil = 0;
      pendingBashContinuationBehindTurn = false;
      bashContinuationInFlight = false;
      bashContinuationBoundaries.clear();
    }
    const bashCommandByToolUseId = new Map<string, string>();
    const BASH_COMMAND_CACHE_LIMIT = 64;
    function noteBashToolUse(e: AgentEvent): void {
      if (e.type !== 'tool_use') return;
      const data = e.data as { toolUseId?: unknown; toolName?: unknown; input?: unknown } | null | undefined;
      if (data?.toolName !== 'Bash' || typeof data.toolUseId !== 'string') return;
      const command = (data.input as { command?: unknown } | null | undefined)?.command;
      if (typeof command !== 'string') return;
      bashCommandByToolUseId.delete(data.toolUseId);
      bashCommandByToolUseId.set(data.toolUseId, command);
      if (bashCommandByToolUseId.size > BASH_COMMAND_CACHE_LIMIT) {
        const oldest = bashCommandByToolUseId.keys().next().value;
        if (oldest !== undefined) bashCommandByToolUseId.delete(oldest);
      }
    }
    const endedBackgroundTaskOutputFiles = new Map<string, string>();
    const ENDED_BACKGROUND_TASK_OUTPUT_LIMIT = 32;
    function rememberEndedBackgroundTaskOutput(taskId: string, outputFile: string): void {
      endedBackgroundTaskOutputFiles.delete(taskId);
      endedBackgroundTaskOutputFiles.set(taskId, outputFile);
      if (endedBackgroundTaskOutputFiles.size > ENDED_BACKGROUND_TASK_OUTPUT_LIMIT) {
        const oldest = endedBackgroundTaskOutputFiles.keys().next().value;
        if (oldest !== undefined) endedBackgroundTaskOutputFiles.delete(oldest);
      }
    }
    const terminalBackgroundTaskIds = new Set<string>();
    const ignoredLateTerminalTaskEvents = new WeakSet<AgentEvent>();

    type ContinuationTaskState = 'running' | 'completed' | 'failed' | 'stopped';
    type ContinuationClaim = {
      id: number;
      tasks: Map<string, ContinuationTaskState>;
      state: 'awaiting' | 'active' | 'cancelled';
      cancellationReason?: TurnContinuationCancellationReason;
      pendingBoundaryEvents: number;
      settled: boolean;
      asyncAnswer?: boolean;
    };
    let nextContinuationId = 1;
    let queuedAsyncAnswer = false;
    let activeContinuationId: number | null = null;
    let continuationCancellationGeneration: number | null = null;
    let stopTerminalEmittedGeneration: number | null = null;
    let turnStop: { generation: number; pending: number; confirmed: number; rejected: boolean; turnEnded: boolean } | null = null;
    let continuationCancellationRequiresQueryRebuild = false;
    let wakeContractReconcileTimer: NodeJS.Timeout | null = null;
    const clearWakeContractReconciliation = (): void => {
      if (!wakeContractReconcileTimer) return;
      clearTimeout(wakeContractReconcileTimer);
      wakeContractReconcileTimer = null;
    };
    const continuationClaims = new Map<number, ContinuationClaim>();
    const continuationListeners = new Set<Parameters<NonNullable<AgentSessionHandle['onTurnContinuationChange']>>[0]>();
    const emitContinuationState = (
      continuationId: number,
      state: 'awaiting' | 'active' | 'cancelled',
      reason?: TurnContinuationCancellationReason,
    ): void => {
      for (const listener of [...continuationListeners]) {
        try {
          if (reason === undefined) listener(continuationId, state);
          else listener(continuationId, state, reason);
        } catch (e) {
          log.warn('turn continuation listener threw', { error: String(e) });
        }
      }
    };
    const activeContinuationClaim = (): ContinuationClaim | null =>
      activeContinuationId === null
        ? null
        : continuationClaims.get(activeContinuationId) ?? null;
    const isAnyProductTurnActive = (): boolean =>
      turnInFlight ||
      activeContinuationClaim()?.state === 'awaiting' ||
      pendingContinuationTerminalBoundaries > 0;
    const hasSteerableTurn = (): boolean =>
      !closed && !turnState.interruptRequested && continuationCancellationGeneration === null &&
      (turnInFlight || activeContinuationClaim()?.state === 'awaiting');
    const releaseSettledContinuationClaim = (claim: ContinuationClaim): void => {
      if (!claim.settled || claim.pendingBoundaryEvents > 0) return;
      continuationClaims.delete(claim.id);
    };
    const retireContinuationTasks = (claim: ContinuationClaim): void => {
      for (const taskId of claim.tasks.keys()) {
        runningBackgroundTasks.delete(taskId);
        terminalBackgroundTaskIds.add(taskId);
      }
    };
    const cancelActiveContinuation = (reason: TurnContinuationCancellationReason): ContinuationClaim | null => {
      queuedAsyncAnswer = false;
      const claim = activeContinuationClaim();
      if (!claim || claim.state !== 'awaiting') return null;
      claim.state = 'cancelled';
      claim.cancellationReason = reason;
      claim.settled = true;
      activeContinuationId = null;
      clearWakeContractReconciliation();
      log.info('turn continuation cancelled', { reason, continuationId: claim.id });
      emitContinuationState(claim.id, 'cancelled', reason);
      releaseSettledContinuationClaim(claim);
      return claim;
    };
    const settleActiveContinuation = (reason: string): void => {
      const claim = activeContinuationClaim();
      if (!claim || claim.state !== 'active') return;
      claim.settled = true;
      activeContinuationId = null;
      clearWakeContractReconciliation();
      log.info('turn continuation settled without a follow-up turn', {
        reason,
        continuationId: claim.id,
      });
      releaseSettledContinuationClaim(claim);
    };
    const discardActiveContinuation = (reason: string, forceRelease = false): void => {
      queuedAsyncAnswer = false;
      clearWakeContractReconciliation();
      if (continuationClaims.size > 0) {
        log.debug('discarding turn continuation claims', {
          reason,
          continuationIds: [...continuationClaims.keys()],
        });
      }
      activeContinuationId = null;
      for (const claim of continuationClaims.values()) {
        claim.settled = true;
        releaseSettledContinuationClaim(claim);
      }
      if (forceRelease) continuationClaims.clear();
    };
    const consumeTaskNotificationsForActiveSegment = (claim: ContinuationClaim): void => {
      for (const [taskId, state] of claim.tasks) {
        if (state === 'completed' || state === 'failed') claim.tasks.delete(taskId);
      }
    };
    const captureContinuationBoundary = (event: AgentEvent): boolean => {
      if (event.type !== 'done') return false;
      const existing = activeContinuationClaim();
      const interruptedGeneration =
        turnState.interruptRequested &&
        turnState.interruptGeneration === turnState.generation;
      if (interruptedGeneration && existing?.state === 'awaiting') {
        retireContinuationTasks(existing);
        existing.settled = true;
        activeContinuationId = null;
        releaseSettledContinuationClaim(existing);
        return true;
      }
      if (existing?.state === 'awaiting') {
        event.turnContinuationId = existing.id;
        existing.pendingBoundaryEvents += 1;
        return false;
      }
      const wasActiveContinuation = existing?.state === 'active';
      const carriedTasks = existing?.state === 'active'
        ? new Map(
            [...existing.tasks].filter(([, state]) => state !== 'stopped'),
          )
        : new Map<string, ContinuationTaskState>();
      if (existing?.state === 'active') {
        existing.settled = true;
        activeContinuationId = null;
        releaseSettledContinuationClaim(existing);
      }
      if (
        interruptedGeneration ||
        continuationCancellationGeneration === turnState.generation
      ) {
        queuedAsyncAnswer = false;
        if (interruptedGeneration && existing) retireContinuationTasks(existing);
        return wasActiveContinuation;
      }
      const wakeTasks = [...runningBackgroundTasks.entries()].filter(([, info]) => info.wake);
      for (const [taskId] of wakeTasks) {
        if (!carriedTasks.has(taskId)) carriedTasks.set(taskId, 'running');
      }
      const asyncAnswer = queuedAsyncAnswer;
      queuedAsyncAnswer = false;
      if (carriedTasks.size === 0 && !asyncAnswer) return wasActiveContinuation;
      const claim: ContinuationClaim = {
        id: nextContinuationId++,
        state: 'awaiting',
        tasks: carriedTasks,
        pendingBoundaryEvents: 1,
        settled: false,
        ...(asyncAnswer ? { asyncAnswer: true } : {}),
      };
      continuationClaims.set(claim.id, claim);
      activeContinuationId = claim.id;
      event.turnContinuationId = claim.id;
      armWakeContractReconciliation(claim);
      log.info('turn continuation claim created', {
        continuationId: claim.id,
        carriedTasks: [...carriedTasks.entries()].map(([taskId, state]) => ({
          taskId,
          state,
        })),
        wasActiveContinuation,
      });
      return false;
    };
    const reconcileActiveContinuation = (): ContinuationClaim | null => {
      const claim = activeContinuationClaim();
      if (!claim || claim.state !== 'awaiting') return null;
      const states = [...claim.tasks.values()];
      if (
        !claim.asyncAnswer &&
        states.length > 0 &&
        states.every((state) => state === 'stopped')
      ) {
        return cancelActiveContinuation('all_wake_tasks_stopped');
      }
      return null;
    };
    const markWakeTasksStopped = (
      taskIds: readonly string[],
      reason: string,
    ): ContinuationClaim | null => {
      const claim = activeContinuationClaim();
      for (const taskId of taskIds) {
        const info = runningBackgroundTasks.get(taskId);
        const claimTracksWakeTask =
          (claim?.state === 'awaiting' || claim?.state === 'active') &&
          claim.tasks.has(taskId);
        if (!info?.wake && !claimTracksWakeTask) continue;
        runningBackgroundTasks.delete(taskId);
        terminalBackgroundTaskIds.add(taskId);
        if (claim?.state === 'awaiting' || claim?.state === 'active') {
          claim.tasks.set(taskId, 'stopped');
        }
      }
      const cancelledClaim = reconcileActiveContinuation();
      if (taskIds.length > 0) {
        log.info('marked wake tasks stopped before provider notification', { reason, taskIds });
      }
      return cancelledClaim;
    };
    function noteBackgroundTaskEvent(e: AgentEvent): ContinuationClaim | null {
      if (e.type !== 'agent_task_update') return null;
      const data = e.data as
        | {
            taskId?: unknown;
            status?: unknown;
            taskType?: unknown;
            parentToolUseId?: unknown;
            title?: unknown;
            outputFile?: unknown;
          }
        | null
        | undefined;
      const taskId = typeof data?.taskId === 'string' ? data.taskId : undefined;
      if (!taskId) return null;
      const status = data?.status;
      if (status === 'running') {
        if (continuationCancellationGeneration !== null) {
          log.debug('ignoring task activity after user-cancelled continuation', {
            taskId,
            cancellationGeneration: continuationCancellationGeneration,
          });
          ignoredLateTerminalTaskEvents.add(e);
          return null;
        }
        if (terminalBackgroundTaskIds.has(taskId)) {
          log.debug('ignoring late running update for terminal background task', { taskId });
          ignoredLateTerminalTaskEvents.add(e);
          return null;
        }
        const prev = runningBackgroundTasks.get(taskId);
        const wake =
          prev?.wake === true ||
          (typeof data?.taskType === 'string' && WAKE_BACKGROUND_TASK_TYPES.has(data.taskType));
        const taskType =
          typeof data?.taskType === 'string' && data.taskType ? data.taskType : prev?.taskType;
        const toolUseId =
          typeof data?.parentToolUseId === 'string' && data.parentToolUseId
            ? data.parentToolUseId
            : prev?.toolUseId;
        const launchCommand = toolUseId ? bashCommandByToolUseId.get(toolUseId) : undefined;
        const commandKind =
          prev?.commandKind ??
          (taskType === 'local_bash' && launchCommand !== undefined
            ? classifyBackgroundCommand(launchCommand)
            : undefined);
        if (commandKind && data) {
          (data as { backgroundCommandKind?: BackgroundCommandKind }).backgroundCommandKind = commandKind;
        }
        runningBackgroundTasks.set(taskId, {
          wake,
          taskType,
          toolUseId,
          title: typeof data?.title === 'string' && data.title ? data.title : prev?.title,
          outputFile:
            typeof data?.outputFile === 'string' && data.outputFile ? data.outputFile : prev?.outputFile,
          ...(commandKind ? { commandKind } : {}),
        });
        const claim = activeContinuationClaim();
        if ((claim?.state === 'awaiting' || claim?.state === 'active') && wake) {
          claim.tasks.set(taskId, 'running');
        }
        return null;
      } else if (status === 'completed' || status === 'failed' || status === 'stopped') {
        const prev = runningBackgroundTasks.get(taskId);
        if (
          prev?.taskType === 'local_bash' && status !== 'stopped' &&
          !closed && continuationCancellationGeneration === null
        ) {
          pendingBashContinuationBehindTurn = turnInFlight;
          pendingBashContinuationUntil = turnInFlight ? 0 : performance.now() + WAKE_CONTRACT_GRACE_MS;
        }
        const endedOutputFile =
          typeof data?.outputFile === 'string' && data.outputFile ? data.outputFile : prev?.outputFile;
        if (endedOutputFile) rememberEndedBackgroundTaskOutput(taskId, endedOutputFile);
        runningBackgroundTasks.delete(taskId);
        terminalBackgroundTaskIds.add(taskId);
        const claim = activeContinuationClaim();
        if (
          (claim?.state === 'awaiting' || claim?.state === 'active') &&
          (prev?.wake || claim.tasks.has(taskId))
        ) {
          claim.tasks.set(taskId, status);
          if (claim.state === 'awaiting') {
            const cancelledClaim = reconcileActiveContinuation();
            if (!cancelledClaim) armWakeContractReconciliation(claim);
            return cancelledClaim;
          }
        }
      }
      return null;
    }
    const emitCancelledContinuationBoundary = (
      claim: ContinuationClaim,
      reason: string,
      doneData?: Record<string, unknown>,
      options: { acceptLateContinuation?: boolean } = {},
    ): void => {
      log.info('emitting terminal boundary for cancelled turn continuation', {
        reason,
        continuationId: claim.id,
      });
      const stoppedByUser = turnState.interruptRequested && turnState.interruptGeneration === turnState.generation;
      const boundaryData = stoppedByUser ? { ...doneData, replyInterrupted: true } : doneData;
      if (emitTurnBoundary('turn_continuation_cancelled', boundaryData, true)) {
        stopTerminalEmittedGeneration = turnState.generation;
        if (options.acceptLateContinuation) return;
        continuationCancellationGeneration = turnState.generation;
        continuationCancellationRequiresQueryRebuild = true;
      }
    };
    const claimTasksAllTerminal = (claim: ContinuationClaim): boolean => {
      if (claim.tasks.size === 0) return claim.asyncAnswer === true;
      for (const state of claim.tasks.values()) {
        if (state === 'running') return false;
      }
      return true;
    };
    const armWakeContractReconciliation = (claim: ContinuationClaim): void => {
      if (claim.state !== 'awaiting' || !claimTasksAllTerminal(claim)) return;
      clearWakeContractReconciliation();
      wakeContractReconcileTimer = setTimeout(() => {
        wakeContractReconcileTimer = null;
        const current = activeContinuationClaim();
        if (
          !current ||
          current.id !== claim.id ||
          current.state !== 'awaiting' ||
          !claimTasksAllTerminal(current)
        ) {
          return;
        }
        log.info('wake contract unfulfilled: all wake tasks terminal without continuation activity', {
          continuationId: current.id,
          tasks: [...current.tasks.entries()],
        });
        cancelActiveContinuation('wake_contract_unfulfilled');
        emitCancelledContinuationBoundary(current, 'wake_contract_unfulfilled', undefined, {
          acceptLateContinuation: true,
        });
      }, WAKE_CONTRACT_GRACE_MS);
      (wakeContractReconcileTimer as unknown as { unref?: () => void }).unref?.();
    };

    const releaseEventAccounting = (event: AgentEvent): void => {
      bashContinuationBoundaries.delete(event);
      if (event.turnContinuationId !== undefined) {
        const claim = continuationClaims.get(event.turnContinuationId);
        if (claim) {
          claim.pendingBoundaryEvents = Math.max(0, claim.pendingBoundaryEvents - 1);
          releaseSettledContinuationClaim(claim);
        }
      }
      if (continuationTerminalBoundaryEvents.delete(event)) {
        pendingContinuationTerminalBoundaries = Math.max(
          0,
          pendingContinuationTerminalBoundaries - 1,
        );
      }
    };
    const pushForwardedEvent = (event: AgentEvent): boolean => {
      const accepted = eventQueue.push(event);
      if (!accepted) releaseEventAccounting(event);
      return accepted;
    };

    const consumedEventStream = async function* (): AsyncGenerator<AgentEvent> {
      try {
        for await (const event of eventQueue) {
          try {
            bashContinuationBoundaries.delete(event);
            yield event;
          } finally {
            releaseEventAccounting(event);
          }
        }
      } finally {
        clearPendingBashContinuations();
        activeContinuationId = null;
        continuationClaims.clear();
        continuationListeners.clear();
        pendingContinuationTerminalBoundaries = 0;
        clearWakeContractReconciliation();
      }
    };
    const runningWakeTaskIds = (): string[] =>
      [...runningBackgroundTasks.entries()]
        .filter(([, info]) => info.wake)
        .map(([taskId]) => taskId);

    function stopRunningWakeBackgroundTasks(
      reason: string,
    ): Array<{ taskId: string; promise: Promise<void> }> {
      if (runningBackgroundTasks.size === 0) return [];
      const wakeIds = runningWakeTaskIds();
      if (wakeIds.length === 0) return [];
      if (typeof q.stopTask !== 'function') {
        log.warn('stopTask unavailable on current query; background wake tasks left running', {
          reason,
          wakeIds,
        });
        return [];
      }
      log.info('stopping running background wake tasks', { reason, wakeIds });
      const requests: Array<{ taskId: string; promise: Promise<void> }> = [];
      for (const taskId of wakeIds) {
        let stopTaskPromise: Promise<void>;
        try {
          stopTaskPromise = Promise.resolve(q.stopTask(taskId));
        } catch (error) {
          stopTaskPromise = Promise.reject(error);
        }
        const promise = stopTaskPromise.then(
          () => {
            log.debug('background wake task stop acknowledged', {
              reason,
              taskId,
            });
          },
          (e: unknown) => {
            log.warn('stopTask failed (task already finished, or remote daemon predates query/stopTask)', {
              taskId,
              error: String(e),
            });
            throw e;
          },
        );
        void promise.catch(() => undefined);
        requests.push({ taskId, promise });
      }
      return requests;
    }

    async function settleWakeStopRequests(
      requests: Array<{ taskId: string; promise: Promise<void> }>,
    ): Promise<{ fulfilledWakeIds: string[]; rejectedWakeIds: string[] }> {
      const settled = await Promise.allSettled(requests.map(({ promise }) => promise));
      const fulfilledWakeIds: string[] = [];
      const rejectedWakeIds: string[] = [];
      requests.forEach(({ taskId }, index) => {
        if (settled[index]?.status === 'fulfilled') fulfilledWakeIds.push(taskId);
        else rejectedWakeIds.push(taskId);
      });
      return { fulfilledWakeIds, rejectedWakeIds };
    }

    async function waitForGracefulStopStep<T>(
      promise: Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> {
      if (!signal) return promise;
      if (signal.aborted) throw new DOMException('aborted', 'AbortError');
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          cleanup();
          reject(new DOMException('aborted', 'AbortError'));
        };
        const cleanup = () => signal.removeEventListener('abort', onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
        void promise.then(
          (value) => {
            cleanup();
            resolve(value);
          },
          (error) => {
            cleanup();
            reject(error);
          },
        );
      });
    }

    const RESUME_ERROR_CORRELATION_MS = 50;
    let deferResumeFailureBoundary = false;
    let deferredResumeFailureEvents: AgentEvent[] = [];
    let deferredResumeTurnEnd = false;
    let deferredResumeTurnQuery: Query | undefined;
    let deferredResumeFailureTimer: NodeJS.Timeout | null = null;
    function flushDeferredResumeFailure(): void {
      if (deferredResumeFailureTimer) {
        clearTimeout(deferredResumeFailureTimer);
        deferredResumeFailureTimer = null;
      }
      const events = deferredResumeFailureEvents;
      const shouldFinishTurn = deferredResumeTurnEnd;
      const completedQuery = deferredResumeTurnQuery;
      deferredResumeFailureEvents = [];
      deferredResumeTurnEnd = false;
      deferredResumeTurnQuery = undefined;
      deferResumeFailureBoundary = false;
      for (const event of events) forwardEventSink.push(event);
      if (shouldFinishTurn) completeTranslatedTurnEnd(completedQuery);
    }
    function discardDeferredResumeFailure(): void {
      if (deferredResumeFailureTimer) {
        clearTimeout(deferredResumeFailureTimer);
        deferredResumeFailureTimer = null;
      }
      deferredResumeFailureEvents = [];
      deferredResumeTurnEnd = false;
      deferredResumeTurnQuery = undefined;
      deferResumeFailureBoundary = false;
    }
    let pendingTerminalStatusEvent: AgentEvent | undefined;
    const forwardEventSink: AsyncQueue<AgentEvent> = {
      push(e: AgentEvent) {
        if (deferResumeFailureBoundary) {
          deferredResumeFailureEvents.push(e);
          return true;
        }
        noteBashToolUse(e);
        const cancelledContinuation = noteBackgroundTaskEvent(e);
        if (ignoredLateTerminalTaskEvents.delete(e)) return true;
        if (e.type === 'error' && isTerminalAgentErrorEvent(e)) queuedAsyncAnswer = false;
        if (queuedBridgeTurns > 0) {
          if (e.type === 'done') {
            rememberBridgeSuppressedDoneData(e.data);
            log.debug('suppress middle-turn done event (bridge turn active)', {
              reason: (e.data as { reason?: unknown } | null | undefined)?.reason,
              queuedBridgeTurns,
            });
            return true;
          }
          if (e.type === 'status') {
            const running = (e.data as { isRunning?: unknown } | null | undefined)?.isRunning;
            if (running === false) {
              log.debug('suppress middle-turn end-status (bridge turn active)', {
                queuedBridgeTurns,
              });
              return true;
            }
          }
          if (e.type === 'error' && isTerminalAgentErrorEvent(e)) {
            log.warn('suppress middle-turn terminal error (bridge /compact turn failed, user turn will continue)', {
              reason: (e.data as { reason?: unknown } | null | undefined)?.reason,
              message: (e.data as { message?: unknown } | null | undefined)?.message,
              queuedBridgeTurns,
            });
            restoreBridgeAutoCompactSnapshot('bridge_compact_failed');
            const compactError =
              typeof (e.data as { message?: unknown }).message === 'string'
                ? (e.data as { message: string }).message
                : '';
            if (!opts.remoteHostId && isDeterministicHostCompactFailure(compactError)) {
              autoCompactController?.markNeedsRollover('bridge_compact_failed');
            } else {
              autoCompactController?.onCompactCanceled('bridge_compact_failed');
            }
            return true;
          }
        }
        if (hostAutoCompactInFlight && e.type === 'error' && isTerminalAgentErrorEvent(e)) {
          const compactError =
            typeof (e.data as { message?: unknown }).message === 'string'
              ? (e.data as { message: string }).message
              : '';
          log.warn('host auto-compact turn failed', {
            reason: (e.data as { reason?: unknown } | null | undefined)?.reason,
            message: compactError,
          });
          noteHostAutoCompactTerminalFailure(
            compactError || 'Error during compaction: unknown host auto-compact failure',
          );
        }
        if (e.type === 'status') {
          const data = e.data as { isRunning?: unknown } | null | undefined;
          if (data?.isRunning === false) {
            if (pendingTerminalStatusEvent) {
              pushForwardedEvent(pendingTerminalStatusEvent);
            }
            pendingTerminalStatusEvent = e;
            return true;
          }
        }
        if (e.type !== 'done' && pendingTerminalStatusEvent) {
          pushForwardedEvent(pendingTerminalStatusEvent);
          pendingTerminalStatusEvent = undefined;
        }
        if (
          bashContinuationInFlight &&
          ((e.type === 'done') || (e.type === 'error' && isTerminalAgentErrorEvent(e)))
        ) {
          bashContinuationInFlight = false;
          bashContinuationBoundaries.add(e);
        }
        const continuationBeforeCapture = activeContinuationClaim();
        const isContinuationTerminalDone = captureContinuationBoundary(e);
        const continuationAfterCapture = activeContinuationClaim();
        const createdContinuationClaim =
          e.type === 'done' &&
          e.turnContinuationId !== undefined &&
          continuationAfterCapture?.id === e.turnContinuationId &&
          continuationBeforeCapture?.id !== continuationAfterCapture.id
            ? continuationAfterCapture
            : null;
        if (e.type === 'done' && pendingTerminalStatusEvent) {
          const statusEvent = pendingTerminalStatusEvent;
          pendingTerminalStatusEvent = undefined;
          if (e.turnContinuationId !== undefined) {
            statusEvent.turnContinuationId = e.turnContinuationId;
            const claim = continuationClaims.get(e.turnContinuationId);
            if (claim) claim.pendingBoundaryEvents += 1;
          }
          pushForwardedEvent(statusEvent);
        }
        if (isContinuationTerminalDone) {
          continuationTerminalBoundaryEvents.add(e);
          pendingContinuationTerminalBoundaries += 1;
        }
        if (e.type === 'tool_use' || (e.type === 'text' && turnInFlight && !turnState.interruptRequested)) {
          autoReviewAgentText.observe(e);
        }
        if (e.type === 'text' && turnInFlight && !turnState.interruptRequested) {
          const data = e.data as { text?: unknown; isFinal?: unknown } | undefined;
          const text = data?.text;
          const parent = e.agentMeta?.parentUuid;
          if (typeof text === 'string') {
            getToolLoopMonitor(typeof parent === 'string' && parent ? parent : undefined).onAssistantText(text, data?.isFinal === true);
          }
        }
        const accepted = pushForwardedEvent(e);
        if (!accepted && createdContinuationClaim) {
          createdContinuationClaim.settled = true;
          if (activeContinuationId === createdContinuationClaim.id) {
            activeContinuationId = null;
          }
          releaseSettledContinuationClaim(createdContinuationClaim);
        }
        if (accepted && cancelledContinuation) {
          emitCancelledContinuationBoundary(cancelledContinuation, 'task_notification_stopped');
        }
        return accepted;
      },
      end: () => {
        if (pendingTerminalStatusEvent) {
          eventQueue.push(pendingTerminalStatusEvent);
          pendingTerminalStatusEvent = undefined;
        }
        eventQueue.end();
      },
      clear: () => {
        pendingTerminalStatusEvent = undefined;
        eventQueue.clear();
      },
      get pending() { return eventQueue.pending; },
      [Symbol.asyncIterator]: () => eventQueue[Symbol.asyncIterator](),
    };

    const registerClaudeSubagentTask = this.deps.registerClaudeSubagentTask;
    const getClaudeSubagentTaskUsage = this.deps.getClaudeSubagentTaskUsage;
    function completeTranslatedTurnEnd(completedQuery?: Query): void {
      clearPendingTools();
      const gateForTurn = completedQuery ? queryCommandGates.get(completedQuery) : undefined;
      if (gateForTurn) {
        const hasRunningSubagent = [...runningBackgroundTasks.values()].some(
          (task) => task.taskType !== 'local_bash',
        );
        gateForTurn.binding.releaseScope(
          'turn-end',
          hasRunningSubagent ? { mainThreadOnly: true, foregroundOnly: true } : { foregroundOnly: true },
        );
      }
      const endingHostAutoCompact = hostAutoCompactInFlight;
      hostAutoCompactInFlight = false;
      if (queuedBridgeTurns > 0) {
        queuedBridgeTurns -= 1;
        autoCompactController?.onUserInputAccepted();
        log.debug('onTurnEnd: consumed one bridge turn, keeping turnInFlight + plan state', {
          queuedBridgeTurns,
          planTurnActive,
          sdkPermissionMode: confirmedSdkPermissionMode(),
        });
        armUpstreamResponseIdle();
        return;
      }
      resumeValidationPending = false;
      freshSessionValidationPending = false;
      replayableUserInput = null;
      if (planTurnActive && !planModeEntering()) {
        planTurnActive = false;
        planTurnPreserveArmed = false;
        if (!mutablePlanMode) {
          void requestSdkPermissionMode(q, effectiveSdkPermissionMode()).catch((e) => {
            log.warn('plan turn end setPermissionMode failed', { error: String(e) });
          });
        }
      }
      turnInFlight = false;
      if (turnStop?.generation === turnState.generation) turnStop.turnEnded = true;
      startPendingBashContinuationGrace();
      clearUpstreamResponseIdle();
      if (!endingHostAutoCompact) triggerAutoCompactIfNeeded();
    }
    function interruptForToolLoop(verdict: HardToolLoopVerdict, parentToolUseId?: string): void {
      const loopHint = verdict.reason === 'consecutive'
        ? `连续 ${verdict.count} 次发起完全相同的 ${verdict.toolName} 调用`
        : verdict.reason === 'contract'
          ? `连续 ${verdict.count} 次 ${verdict.toolName} 调用因同类参数错误`
            + `(${verdict.contractCategory ?? 'contract'})被拒`
          : `最近 ${verdict.count} 次工具调用一直在极少数几种(含 ${verdict.toolName})之间反复打转`;
      const loopModel = toolLoopGuardModelForScope(parentToolUseId);
      if (bridgeStateActive()) {
        const interruptedBridgeKind = activeBridgeKind;
        const interruptedRewindResumeAt = activeBridgeRewindResumeAt;
        log.warn('tool-loop hard interrupt fired during bridge — clearing bridge state', {
          queuedBridgeTurns,
          activeBridgeKind,
          activeBridgeRewindResumeAt,
        });
        restoreBridgeAutoCompactSnapshot('tool_loop_hard_interrupt');
        autoCompactController?.onCompactCanceled('tool_loop_hard_interrupt');
        clearBridgeState();
        preserveBridgeRetryTarget(interruptedBridgeKind, interruptedRewindResumeAt);
      }
      eventQueue.push({
        type: 'error',
        data: {
          message:
            `上游模型 ${loopModel} ${loopHint},疑似陷入死循环,` +
            `已自动中断当前 turn。可以直接发下一条消息继续,` +
            `已完成的 tool result 都保留。`,
          isTerminal: true,
          reason: 'tool_use_loop_detected',
          toolLoop: {
            kind: verdict.reason,
            count: verdict.count,
            ...(verdict.invalidArgs ? { invalidArgs: verdict.invalidArgs } : {}),
          },
          loopKind: verdict.reason,
          loopCount: verdict.count,
          model: loopModel,
        },
        source: 'claude-code',
      });
      turnInFlight = false;
      clearPendingTools();
      clearUpstreamResponseIdle();
      turnState.interruptRequested = true;
      turnState.interruptGeneration = turnState.generation;
      void q.interrupt().catch((e) => {
        turnState.interruptRequested = false;
        log.warn('tool loop guard: interrupt threw', { error: String(e) });
      });
    }

    function startForwardLoop(currentQ: Query): void {
      const exitDiagnostics = processExitDiagnostics.get(currentQ);
      const currentQueryGate = queryCommandGates.get(currentQ);
      turnState.interruptRequested = false;
      turnState.rejectedSubscriptionWindows = undefined;
      continuationCancellationGeneration = null;
      lastSteerTurnGeneration = null;
      unconsumedSteeredMessageUuids = [];
      lastTopLevelApiMessageId = null;
      requestingSteers = null;
      continuationCancellationRequiresQueryRebuild = false;
      discardActiveContinuation('query_replaced');
      runningBackgroundTasks.clear();
      clearPendingBashContinuations();
      terminalBackgroundTaskIds.clear();
      void (async () => {
        try {
          for await (const rawMsg of currentQ) {
            if (closed) break;
            const rawType = (rawMsg as { type?: string } | null)?.type;
            const rawSubtype = (rawMsg as { subtype?: string } | null)?.subtype;
            const rawStatus = (rawMsg as { status?: string } | null)?.status;
            if (rawType === 'rate_limit_event' && nativeCliAuth) {
              notifyRateLimitInfo(rawMsg, nativeSubscriptionAccount, queryLongLivedTokenVersions.get(currentQ)?.version ?? null);
            }
            const isTerminalTaskNotification =
              rawType === 'system' &&
              rawSubtype === 'task_notification' &&
              (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped');
            if (
              (canceledBridgeQueries.has(currentQ) || rewindTransitionQueries.has(currentQ)) &&
              !(canceledBridgeQueries.has(currentQ) && isTerminalTaskNotification)
            ) {
              continue;
            }
            if (activeBridgeKind !== null && queuedBridgeTurns === 0) {
              log.debug('bridge follow-up turn started — clearing bridge rewind resume point', {
                bridgeKind: activeBridgeKind,
                activeBridgeRewindResumeAt,
              });
              clearBridgeState();
            }
            if (
              continuationCancellationGeneration !== null &&
              (rawType === 'assistant' || rawType === 'stream_event' || rawType === 'result' || rawType === 'rate_limit_event')
            ) {
              log.debug('ignoring provider activity from cancelled continuation query', {
                rawType,
                cancellationGeneration: continuationCancellationGeneration,
              });
              continue;
            }
            const sdkInitObservation = noteSdkInitMcpServerNames(rawMsg);
            if (sdkInitObservation) {
              reportClaudeExpectedHelperAvailability(sdkInitObservation.helperState);
              if (
                mutablePermissionMode === 'auto'
                && !planModeInEffect()
                && mutableAutoReviewCredentialMode === 'oauth-bearer'
                && !usesNativeClaudeAutoReview()
                && nativeAutoQueries.has(currentQ)
              ) {
                try {
                  await requestSdkPermissionMode(currentQ, toSdkPermissionMode(mutablePermissionMode));
                  nativeAutoQueries.delete(currentQ);
                } catch (error) {
                  log.error('failed to downgrade native Auto after SDK settings MCP init', {
                    error: String(error),
                  });
                  try {
                    await currentQ.close();
                  } catch (closeError) {
                    log.warn('failed to close query after native Auto downgrade failure', {
                      error: String(closeError),
                    });
                  }
                  throw new Error(
                    `[MCP_APPROVAL_MODE_DOWNGRADE_FAILED] ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                }
              }
              await refreshSdkMcpProvenance(currentQ);
            }
            const expectedResumeSessionId = resumeValidationPending ? configuredResumeSessionId : undefined;
            const inBandInvalidConversationId =
              expectedResumeSessionId ?? (freshSessionValidationPending ? sdkSessionId : undefined);
            const rawRecord = rawMsg as { type?: unknown; is_error?: unknown; error?: unknown } | null;
            const isResumeErrorCandidate =
              (rawType === 'result' && rawRecord?.is_error === true) ||
              (rawType === 'assistant' && typeof rawRecord?.error === 'string');
            if (inBandInvalidConversationId && isResumeErrorCandidate &&
                isClaudeResumeSessionNotFound(rawMsg, inBandInvalidConversationId)) {
              if (await recoverInvalidResume(currentQ, inBandInvalidConversationId, rawMsg)) return;
              surfaceUnrecoverableInvalidResume(rawMsg);
              return;
            }
            if (deferredResumeFailureEvents.length > 0 || deferredResumeTurnEnd) {
              flushDeferredResumeFailure();
            }
            const rawParentToolUseId = (
              rawMsg as { parent_tool_use_id?: unknown } | null
            )?.parent_tool_use_id;
            const isTopLevelProviderActivity =
              typeof rawParentToolUseId !== 'string' || rawParentToolUseId.length === 0;
            if (isTopLevelProviderActivity && rawType === 'system' && rawSubtype === 'status' && rawStatus === 'requesting') {
              const inputUuids = (rawMsg as { user_message_uuids?: unknown }).user_message_uuids;
              requestingSteers = {
                uuids: Array.isArray(inputUuids)
                  ? unconsumedSteeredMessageUuids.filter(id => inputUuids.includes(id)) : [],
                afterApiMessageId: lastTopLevelApiMessageId,
              };
            }
            if (isTopLevelProviderActivity && rawType === 'result') requestingSteers = null;
            if (
              isTopLevelProviderActivity &&
              (rawType === 'assistant' || rawType === 'stream_event')
            ) {
              const frame = rawMsg as {
                user_message_uuid?: unknown; user_message_uuids?: unknown;
                message?: { id?: unknown };
                event?: { type?: unknown; message?: { id?: unknown } };
              };
              const rawApiId = rawType === 'assistant' ? frame.message?.id
                : frame.event?.type === 'message_start' ? frame.event.message?.id : undefined;
              const apiId = typeof rawApiId === 'string' && rawApiId.length > 0 ? rawApiId : null;
              const startsRequestedResponse = rawType === 'stream_event' && frame.event?.type === 'message_start';
              const requestReceipt = requestingSteers && apiId &&
                (apiId !== requestingSteers.afterApiMessageId || startsRequestedResponse)
                ? requestingSteers : null;
              if (unconsumedSteeredMessageUuids.length > 0 &&
                  (requestReceipt || typeof frame.user_message_uuid === 'string' || Array.isArray(frame.user_message_uuids))) {
                const consumed = new Set(requestReceipt?.uuids);
                if (Array.isArray(frame.user_message_uuids)) {
                  for (const id of frame.user_message_uuids) if (typeof id === 'string') consumed.add(id);
                }
                if (typeof frame.user_message_uuid === 'string') consumed.add(frame.user_message_uuid);
                unconsumedSteeredMessageUuids = unconsumedSteeredMessageUuids.filter(id => !consumed.has(id));
              }
              if (requestReceipt) requestingSteers = null;
              if (apiId) lastTopLevelApiMessageId = apiId;
              resumedStartupQueries.delete(currentQ);
            }
            const noTurnProgress =
              turnState.apiCalls === 0 &&
              turnState.toolUses === 0 &&
              !turnState.sawCompactBoundary &&
              !turnState.hasEmittedText &&
              turnState.text.length === 0;
            const noExpectedContinuation =
              activeContinuationClaim()?.state !== 'awaiting' &&
              !hasPendingBashContinuation() &&
              !bashContinuationInFlight;
            if (
              rawType === 'result' &&
              !turnState.interruptRequested &&
              queuedBridgeTurns === 0 &&
              !hostAutoCompactInFlight &&
              noTurnProgress &&
              noExpectedContinuation &&
              isEmptyZeroTurnSuccessResult(rawMsg)
            ) {
              const isResumedStartupFlush =
                resumedStartupQueries.has(currentQ) &&
                (sendInAcceptPhase || !isSlashCommandUserContent(replayableUserInput?.message.content));
              if (!turnInFlight || isResumedStartupFlush) {
                resumedStartupQueries.delete(currentQ);
                log.debug('ignoring unsolicited empty zero-turn result from Claude SDK', {
                  turnInFlight,
                  sendInAcceptPhase,
                  resumedStartupFlush: isResumedStartupFlush,
                  sdkSessionId,
                });
                continue;
              }
            }
            if (rawType === 'result') {
              resumedStartupQueries.delete(currentQ);
            }
            if (
              !turnInFlight &&
              !turnState.interruptRequested &&
              !stopRetiringQueries.has(currentQ) &&
              queuedBridgeTurns === 0 &&
              (
                ((rawType === 'assistant' || rawType === 'stream_event') &&
                  isTopLevelProviderActivity) ||
                ((activeContinuationClaim()?.state === 'awaiting' ||
                  (!pendingBashContinuationBehindTurn && hasPendingBashContinuation())) && rawType === 'result')
              )
            ) {
              const hasPendingBash = hasPendingBashContinuation();
              if (!pendingBashContinuationBehindTurn) {
                if (hasPendingBash) bashContinuationInFlight = true;
                pendingBashContinuationUntil = 0;
              }
              const claim = activeContinuationClaim();
              if (claim?.state === 'awaiting') {
                consumeTaskNotificationsForActiveSegment(claim);
                claim.state = 'active';
                emitContinuationState(claim.id, 'active');
                clearWakeContractReconciliation();
              }
              log.debug('SDK ▶ turn activity without send — marking auto-continued turn in-flight', {
                rawType,
                sdkSessionId,
              });
              const earlyRejections = turnState.rejectedSubscriptionWindows;
              beginNewTurn(mutableFastMode ? 'priority' : 'standard');
              turnState.rejectedSubscriptionWindows = earlyRejections;
              resetToolLoopGuards();
              turnInFlight = true;
              forwardEventSink.push({
                type: 'status',
                source: 'claude-code',
                data: { status: 'Thinking', isRunning: true, providerInitiatedTurn: true },
              });
            }
            noteUpstreamResponseActivity(typeof rawType === 'string' ? rawType : 'unknown');
            if (rawMsg) exitDiagnostics?.noteProtocol(turnState.generation, rawMsg);
            const shouldCorrelateResumeFailure =
              rawType === 'result' && (rawMsg as { is_error?: unknown } | null)?.is_error === true &&
              (resumeValidationPending ||
                (freshSessionValidationPending && !!sdkSessionId && isClaudeResumeSessionNotFound(rawMsg, sdkSessionId)));
            if (shouldCorrelateResumeFailure) deferResumeFailureBoundary = true;
            if (currentQueryGate && rawType === 'system') {
              const sysMsg = rawMsg as {
                task_id?: unknown;
                task_type?: unknown;
                tool_use_id?: unknown;
                is_backgrounded?: unknown;
                status?: unknown;
                patch?: { is_backgrounded?: unknown; status?: unknown; error?: unknown };
              };
              const sysTaskId = typeof sysMsg.task_id === 'string' && sysMsg.task_id ? sysMsg.task_id : undefined;
              const releaseTaskTool = (toolUseId: string, reason: string) => {
                if (sysTaskId) {
                  if (currentQueryGate.settledTaskIds.has(sysTaskId)) return;
                  currentQueryGate.settledTaskIds.add(sysTaskId);
                }
                currentQueryGate.binding.releaseTool(toolUseId, reason);
              };
              const moveTaskToBackground = (toolUseId: string, reason: string) => {
                if (sysTaskId) {
                  if (currentQueryGate.settledTaskIds.has(sysTaskId)) return;
                  currentQueryGate.settledTaskIds.add(sysTaskId);
                  currentQueryGate.backgroundLocalBashToolByTaskId.set(sysTaskId, toolUseId);
                }
                currentQueryGate.binding.moveToolToBackground(toolUseId, reason);
              };
              const releaseEndedBackgroundTask = (): boolean => {
                const toolUseId = sysTaskId && currentQueryGate.backgroundLocalBashToolByTaskId.get(sysTaskId);
                if (!toolUseId) return false;
                currentQueryGate.backgroundLocalBashToolByTaskId.delete(sysTaskId);
                currentQueryGate.binding.releaseTool(toolUseId, 'background-task-ended');
                return true;
              };
              if (rawSubtype === 'task_started' && sysMsg.task_type === 'local_bash') {
                const bashToolUseId =
                  typeof sysMsg.tool_use_id === 'string' && sysMsg.tool_use_id ? sysMsg.tool_use_id : undefined;
                if (bashToolUseId) {
                  if (sysMsg.is_backgrounded === false && sysTaskId) {
                    currentQueryGate.foregroundLocalBashToolByTaskId.set(sysTaskId, bashToolUseId);
                  } else if (sysMsg.is_backgrounded !== false) {
                    moveTaskToBackground(bashToolUseId, 'background-task-started');
                  }
                }
              } else if (rawSubtype === 'task_updated' && sysTaskId) {
                if (sysMsg.patch?.is_backgrounded === true) {
                  const bashToolUseId = currentQueryGate.foregroundLocalBashToolByTaskId.get(sysTaskId);
                  if (bashToolUseId) {
                    currentQueryGate.foregroundLocalBashToolByTaskId.delete(sysTaskId);
                    moveTaskToBackground(bashToolUseId, 'background-task-updated');
                  }
                }
                const rawPatchStatus =
                  typeof sysMsg.patch?.status === 'string' && sysMsg.patch.status.length > 0
                    ? sysMsg.patch.status
                    : undefined;
                const patchHasError =
                  typeof sysMsg.patch?.error === 'string' && sysMsg.patch.error.length > 0;
                if (
                  (rawPatchStatus !== undefined || patchHasError) &&
                  mapTaskUpdatedStatus(rawPatchStatus, patchHasError) !== 'running' &&
                  !releaseEndedBackgroundTask()
                ) {
                  const bashToolUseId = currentQueryGate.foregroundLocalBashToolByTaskId.get(sysTaskId);
                  if (bashToolUseId) {
                    currentQueryGate.foregroundLocalBashToolByTaskId.delete(sysTaskId);
                    releaseTaskTool(bashToolUseId, 'background-task-ended');
                  } else {
                    const tracked = runningBackgroundTasks.get(sysTaskId);
                    if (tracked?.taskType === 'local_bash') {
                      if (tracked.toolUseId) {
                        releaseTaskTool(tracked.toolUseId, 'background-task-ended');
                      }
                    } else {
                      currentQueryGate.binding.releaseScope('subagent-ended', {
                        foregroundOnly: true,
                        subagentId: sysTaskId,
                      });
                    }
                  }
                }
              } else if (
                rawSubtype === 'task_notification' &&
                sysTaskId &&
                (sysMsg.status === 'completed' ||
                  sysMsg.status === 'failed' ||
                  sysMsg.status === 'stopped') &&
                !releaseEndedBackgroundTask()
              ) {
                const bashToolUseId = currentQueryGate.foregroundLocalBashToolByTaskId.get(sysTaskId);
                if (bashToolUseId) {
                  currentQueryGate.foregroundLocalBashToolByTaskId.delete(sysTaskId);
                  releaseTaskTool(bashToolUseId, 'background-task-ended');
                } else {
                  const tracked = runningBackgroundTasks.get(sysTaskId);
                  if (tracked?.taskType === 'local_bash') {
                    const resolvedToolUseId =
                      typeof sysMsg.tool_use_id === 'string' && sysMsg.tool_use_id
                        ? sysMsg.tool_use_id
                        : tracked.toolUseId;
                    if (resolvedToolUseId) {
                      releaseTaskTool(resolvedToolUseId, 'background-task-ended');
                    }
                  } else {
                    currentQueryGate.binding.releaseScope('subagent-ended', {
                      foregroundOnly: true,
                      subagentId: sysTaskId,
                    });
                  }
                }
              }
            }
            translateSdkMessage(rawMsg, forwardEventSink, {
              rt: runtimeState,
              turn: turnState,
              log,
              getModel: () => mutableModel,
              getProviderId: () => mutableProviderId,
              nativeSubscription: nativeCliAuth,
              getModelContextWindow: () => appliedContextWindow,
              getEffort: () => mutableEffort,
              getPermissionMode: () => mutablePermissionMode,
              getFastMode: () => mutableFastMode,
              resolveRequestStartedAt: opts.resolveRequestStartedAt,
              getSdkSessionId: () => sdkSessionId,
              modelUsageCumulativeStartsAtZero: () =>
                modelUsageStartsAtZeroQueries.has(currentQ),
              getLogTitle: () => lastSendTitle,
              tracker: usageTracker,
              preserveUnmeasuredContext: !!configuredResumeSessionId,
              onSessionId: (sid) => {
                if (sid) trackRequestSession(sid);
                if (sid && unacceptedForks.has(currentQ)) {
                  sdkSessionId = sid;
                  return;
                }
                if (sid && sid !== publishedSdkSessionId) {
                  sdkSessionId = sid;
                  durableSdkSessionId = sid;
                  publishedSdkSessionId = sid;
                  eventQueue.push({ type: 'session_id', data: sid, source: 'claude-code' });
                }
              },
              onSubagentTaskLaunched: (task) => {
                registerClaudeSubagentTask?.(task);
              },
              getSubagentTaskUsage: (taskId, sdkId) => getClaudeSubagentTaskUsage?.(taskId, opts.remoteHostId ? undefined : sdkId),
              onTurnEnd: () => {
                if (deferResumeFailureBoundary) {
                  deferredResumeTurnEnd = true;
                  deferredResumeTurnQuery = currentQ;
                  return;
                }
                completeTranslatedTurnEnd(currentQ);
              },
              onToolUseStart: (
                id: string,
                toolName?: unknown,
                input?: unknown,
                parentToolUseId?: string,
                inputStreaming?: boolean,
              ) => {
                getToolLoopMonitor(parentToolUseId).onToolUse(id, toolName, input);
                if (!inputStreaming) {
                  pendingToolIds.add(id);
                  clearUpstreamResponseIdle();
                }
              },
              onToolResultDone: (
                id: string,
                output: string,
                parentToolUseId?: string,
                isError?: boolean,
                toolResultBatchId?: string,
              ) => {
                if (currentQueryGate) {
                  if (isError) currentQueryGate.binding.releaseTool(id, 'tool-result');
                  else currentQueryGate.binding.releaseLaunchedTool(id, 'tool-result');
                  for (const [taskId, toolUseId] of currentQueryGate.foregroundLocalBashToolByTaskId) {
                    if (toolUseId !== id) continue;
                    currentQueryGate.foregroundLocalBashToolByTaskId.delete(taskId);
                    currentQueryGate.settledTaskIds.add(taskId);
                  }
                }
                pendingToolIds.delete(id);
                const toolUseId = approvalLogId('tool', id);
                if (approvedToolLogIds.delete(toolUseId)) {
                  toolApprovalLog.debug('Claude tool approval', {
                    stage: 'execution',
                    toolUseId,
                    outcome: isError === true ? 'failure' : 'success',
                  });
                }
                if (turnInFlight) {
                  const verdict = getToolLoopMonitor(parentToolUseId).onToolResult(
                    id,
                    output,
                    isError === true,
                    toolResultBatchId,
                  );
                  if (verdict.kind === 'hard') {
                    interruptForToolLoop(verdict, parentToolUseId);
                    return;
                  }
                }
                if (pendingToolIds.size === 0) armUpstreamResponseIdle();
              },
              ...(autoCompactController
                ? {
                    onUsageUpdate: (used, window) => {
                      if (usageTracker.contextPredatesCompact) return;
                      autoCompactController.onUsageUpdate(used, window);
                    },
                    onCompactBoundary: (postTokens) => {
                      autoCompactController.onCompactBoundary(postTokens);
                    },
                  }
                : {}),
            });
            if (shouldCorrelateResumeFailure) {
              deferResumeFailureBoundary = false;
              deferredResumeFailureTimer = setTimeout(
                flushDeferredResumeFailure,
                RESUME_ERROR_CORRELATION_MS,
              );
            }
          }
          flushDeferredResumeFailure();
          log.debug('event loop done (stream_end)');
          if (closed) {
            eventQueue.push({
              type: 'done',
              data: { ...(attachUnsettledUsageToSyntheticDone() ?? {}), reason: 'stream_end' },
              source: 'claude-code',
            });
          } else if (pendingRewindTo || rewindTransitionQueries.has(currentQ) || canceledBridgeQueries.has(currentQ)) {
            if (isCurrentQuery(currentQ) && queuedBridgeTurns > 0 && canceledBridgeQueries.has(currentQ)) {
              log.warn('event loop stream_end during canceled bridge — clearing bridge counter', {
                queuedBridgeTurns,
                pendingRewindTo,
                activeBridgeRewindResumeAt,
                rewindTransition: rewindTransitionQueries.has(currentQ),
                canceledBridge: canceledBridgeQueries.has(currentQ),
              });
              clearBridgeState();
            }
            if (isCurrentQuery(currentQ)) {
              clearPendingTools();
            }
          } else if (activeBridgeKind !== null) {
            log.warn('event loop ended unexpectedly during bridge turn');
            clearBridgeState();
            eventQueue.push({
              type: 'error',
              data: {
                message: 'Claude Code stream ended during bridge turn. Turn ended — please resend.',
                reason: 'bridge_stream_closed',
                isTerminal: true,
              },
              source: 'claude-code',
            });
            if (turnInFlight) {
              emitTurnBoundary('bridge_stream_closed');
            }
            teardownDeadHandle('bridge stream_end teardown');
          } else {
            log.warn('event loop ended unexpectedly (likely remote daemon shutdown)');
            eventQueue.push({
              type: 'error',
              data: {
                message: '[REMOTE_DAEMON_CLOSED] Remote connection interrupted (daemon may be upgrading/restarting). Turn ended — please resend.',
                reason: 'remote_daemon_closed',
              },
              source: 'claude-code',
            });
            eventQueue.push({
              type: 'done',
              data: { ...(attachUnsettledUsageToSyntheticDone() ?? {}), reason: 'remote_daemon_closed' },
              source: 'claude-code',
            });
            teardownDeadHandle('U2 fallback');
          }
        } catch (e) {
          const expectedResumeSessionId = resumeValidationPending ? configuredResumeSessionId : undefined;
          const diagnostic = exitDiagnostics?.describe(e, turnState.generation) ?? { message: String(e) };
          const errorMessage = diagnostic.message;
          const invalidConversationId =
            expectedResumeSessionId ??
            (freshSessionValidationPending ? sdkSessionId : undefined);
          if (!closed && invalidConversationId &&
              isClaudeResumeSessionNotFound(e, invalidConversationId)) {
            if (await recoverInvalidResume(currentQ, invalidConversationId, e)) return;
            surfaceUnrecoverableInvalidResume(e);
          } else if (closed) {
            flushDeferredResumeFailure();
            log.debug('event loop exited (closed)', { reason: errorMessage });
          } else if (pendingRewindTo || rewindTransitionQueries.has(currentQ) || canceledBridgeQueries.has(currentQ)) {
            flushDeferredResumeFailure();
            log.debug('event loop exited (rewind/canceled bridge transition)', {
              reason: errorMessage,
              pendingRewindTo,
              activeBridgeRewindResumeAt,
              rewindTransition: rewindTransitionQueries.has(currentQ),
              canceledBridge: canceledBridgeQueries.has(currentQ),
            });
            if (isCurrentQuery(currentQ) && queuedBridgeTurns > 0 && canceledBridgeQueries.has(currentQ)) {
              log.warn('event loop exited during canceled bridge — clearing bridge counter', {
                queuedBridgeTurns,
                pendingRewindTo,
                activeBridgeRewindResumeAt,
                rewindTransition: rewindTransitionQueries.has(currentQ),
                canceledBridge: canceledBridgeQueries.has(currentQ),
              });
              clearBridgeState();
            }
            if (isCurrentQuery(currentQ)) {
              clearPendingTools();
            }
          } else if (activeBridgeKind !== null) {
            flushDeferredResumeFailure();
            log.error('event loop crashed during bridge turn', {
              error: errorMessage,
              activeBridgeRewindResumeAt,
              queuedBridgeTurns,
            });
            clearBridgeState();
            eventQueue.push({
              type: 'error',
              data: { ...diagnostic, isTerminal: true, reason: 'bridge_sdk_stream_crashed' },
              source: 'claude-code',
            });
            if (turnInFlight) {
              emitTurnBoundary('bridge_sdk_stream_crashed');
            }
            teardownDeadHandle('bridge crash teardown');
          } else {
            flushDeferredResumeFailure();
            const turnWasInFlight = turnInFlight;
            const continuationAwaitingSegment = activeContinuationClaim()?.state === 'awaiting';
            if (
              (!turnWasInFlight && !continuationAwaitingSegment) ||
              pendingContinuationTerminalBoundaries > 0
            ) {
              log.warn('event loop crashed while idle; skipping terminal error', {
                error: errorMessage,
              });
              teardownDeadHandle('idle crash teardown');
            } else {
              log.error('event loop crashed', diagnostic);
              eventQueue.push({
                type: 'error',
                data: { ...diagnostic, isTerminal: true, reason: 'sdk_stream_crashed' },
                source: 'claude-code',
              });
              if (turnWasInFlight) {
                emitTurnBoundary('sdk_stream_crashed');
              }
              teardownDeadHandle('crash teardown');
            }
          }
        } finally {
          currentQueryGate?.retire('query-stream-ended');
          if (closed || isCurrentQuery(currentQ)) {
            clearUpstreamResponseIdle();
            clearPendingTools();
          }
          if (closed) eventQueue.end();
        }
      })();
    }

    async function clearInvalidResumeSession(
      expectedResumeSessionId: string,
      source: 'transcript_preflight' | 'sdk_runtime',
    ): Promise<boolean> {
      if ((requireNativeResume && resumeValidationPending)
        || resumeRecoveryAttempted || !opts.onInvalidResumeSession) return false;
      try {
        const cleared = await opts.onInvalidResumeSession(expectedResumeSessionId);
        if (!cleared) {
          log.warn('invalid resume CAS did not match; refusing to overwrite concurrent session id', {
            expectedResumeSessionId, source,
          });
          return false;
        }
        resumeRecoveryAttempted = true;
        resumeValidationPending = false;
        freshSessionValidationPending = false;
        configuredResumeSessionId = undefined;
        sdkSessionId = undefined;
        durableSdkSessionId = undefined;
        log.warn('invalid resume id cleared; switching to a fresh Claude conversation', {
          expectedResumeSessionId, source,
        });
        return true;
      } catch (error) {
        log.error('invalid resume CAS failed', {
          expectedResumeSessionId, source,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    }
    async function recoverInvalidResume(
      currentQ: Query,
      expectedResumeSessionId: string,
      evidence: unknown,
    ): Promise<boolean> {
      let releaseIdleResumeGate: (() => void) | undefined;
      idleResumeRebuildGate = new Promise<void>((resolve) => { releaseIdleResumeGate = resolve; });
      const releaseGate = (): void => {
        if (!releaseIdleResumeGate) return;
        idleResumeRebuildGate = null;
        releaseIdleResumeGate();
        releaseIdleResumeGate = undefined;
      };
      discardDeferredResumeFailure();
      if (!(await clearInvalidResumeSession(expectedResumeSessionId, 'sdk_runtime'))) {
        releaseGate();
        return false;
      }
      const replayInput = replayableUserInput;
      log.warn(
        replayInput
          ? 'recovering invalid resume with one fresh retry'
          : 'recovering invalid resume before any user turn; rebuilding fresh idle session',
        {
          expectedResumeSessionId,
          evidence: evidence instanceof Error ? evidence.message : String(evidence),
        },
      );
      clearUpstreamResponseIdle();
      clearPendingTools();
      restoreBridgeAutoCompactSnapshot('invalid_resume_recovery');
      autoCompactController?.onCompactCanceled('invalid_resume_recovery');
      clearBridgeState();
      try { inputQueue.end(); } catch (error) {
        log.debug('invalid resume recovery: old input queue end failed', { error: String(error) });
      }
      try { await Promise.resolve(currentQ.close()); } catch (error) {
        log.debug('invalid resume recovery: old query close failed', { error: String(error) });
      }
      if (closed) {
        releaseGate();
        log.debug('invalid resume recovery aborted: handle closed while old query was closing');
        return true;
      }
      inputQueue = createAsyncQueue<SdkUserInput>();
      abortController = new AbortController();
      runtimeState.lastResultUsageAggregate = null;
      runtimeState.settledProxyUsage = undefined;
      const runtimeSnapshot: QueryRuntimeSnapshot = {
        model: mutableModel,
        providerId: mutableProviderId,
        effort: mutableEffort,
        fastMode: mutableFastMode,
      };
      if (replayInput) {
        beginNewTurn(runtimeSnapshot.fastMode ? 'priority' : 'standard');
        resetToolLoopGuards();
        turnInFlight = true;
      }
      try {
        q = await buildQuery({ permissionMode: currentTurnSdkPermissionMode(), fresh: true });
        if (closed) {
          releaseGate();
          try { inputQueue.end(); } catch (endError) {
            log.debug('invalid resume recovery: replacement queue end after close failed', { error: String(endError) });
          }
          try { q.close(); } catch (closeError) {
            log.warn('invalid resume recovery: closing replacement query after handle close failed', { error: String(closeError) });
          }
          log.debug('invalid resume recovery aborted: handle closed during rebuild');
          return true;
        }
        startForwardLoop(q);
        await replayRuntimeDrift(runtimeSnapshot, 'invalid resume rebuild');
        releaseGate();
        if (replayInput) {
          assertQueryAcceptsInput();
          if (!inputQueue.push(replayInput)) throw new Error('fresh retry input queue rejected replay');
          armUpstreamResponseIdle();
        }
        return true;
      } catch (error) {
        releaseGate();
        log.error('invalid resume fresh retry failed to start', {
          expectedResumeSessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        eventQueue.push({
          type: 'error',
          data: {
            message: `Claude 会话已失效，自动创建新会话时失败：${error instanceof Error ? error.message : String(error)}`,
            isTerminal: true,
            reason: 'resume_session_recovery_failed',
          },
          source: 'claude-code',
        });
        if (turnInFlight) emitTurnBoundary('resume_session_recovery_failed');
        teardownDeadHandle('invalid resume recovery failed');
        return true;
      }
    }
    function surfaceUnrecoverableInvalidResume(evidence: unknown): void {
      discardDeferredResumeFailure();
      eventQueue.push({
        type: 'error',
        data: {
          message: evidence instanceof Error
            ? evidence.message
            : 'Claude 会话已失效，且本地会话 ID 已被并发更新，未执行自动覆盖。请重试。',
          isTerminal: true,
          reason: 'resume_session_not_found',
        },
        source: 'claude-code',
      });
      if (turnInFlight) emitTurnBoundary('resume_session_not_found');
      teardownDeadHandle('unrecoverable invalid resume');
    }

    q = await buildQuery();
    startForwardLoop(q);
    notifySupportedModels(q);

    let acceptingRebuiltSend = false;
    let activeRewindReplay: AbortController | undefined;
    let activeRewindSendOpts: SendOptions | undefined;
    let idleResumeRebuildGate: Promise<void> | null = null;
    let cancellationRebuildGate: Promise<void> | null = null;
    let rewindOperationsInFlight = 0;
    const controlRequestsBlocked = (): boolean =>
      pendingRewindTo !== undefined ||
      acceptingRebuiltSend ||
      idleResumeRebuildGate !== null ||
      continuationCancellationRequiresQueryRebuild ||
      canceledBridgeQueries.has(q);
    type QueryRuntimeSnapshot = {
      model: string;
      providerId: string | null;
      effort: Effort;
      fastMode: boolean;
    };
    const enterSdkPlanMode = async (): Promise<void> => {
      const entry = { query: q, settled: Promise.resolve() };
      const isCurrent = (): boolean =>
        planModeEntry === entry && q === entry.query && !closed && !controlRequestsBlocked();
      planModeEntry = entry;
      const switching = (async () => {
        try {
          await requestSdkPermissionMode(entry.query, 'plan');
        } catch (error) {
          await restoreSdkPermissionMode(entry.query, isCurrent);
          throw error;
        } finally {
          if (planModeEntry === entry) planModeEntry = null;
        }
      })();
      entry.settled = switching.catch(() => {});
      await switching;
    };
    const restoreSdkPermissionMode = async (query: Query, isCurrent: () => boolean): Promise<void> => {
      while (isCurrent()) {
        const sdkMode = toSdkPermissionMode(mutablePermissionMode);
        try {
          await requestSdkPermissionMode(query, sdkMode);
        } catch (error) {
          log.error('failed to restore permission mode; closing query', { error: String(error) });
          if (isCurrent()) retireQueryWithUnknownPermissionMode(query);
          return;
        }
        if (sdkMode === toSdkPermissionMode(mutablePermissionMode)) {
          if (isCurrent() && planModeEntry?.query === query) planModeEntry = null;
          return;
        }
      }
    };
    const retireQueryWithUnknownPermissionMode = (query: Query): void => {
      const reason = 'permission_mode_restore_failed';
      if (bridgeStateActive()) {
        restoreBridgeAutoCompactSnapshot(reason);
        autoCompactController?.onCompactCanceled(reason);
        preserveBridgeRetryTarget(activeBridgeKind, activeBridgeRewindResumeAt);
        clearBridgeState();
      }
      canceledBridgeQueries.add(query);
      continuationCancellationGeneration = turnState.generation;
      continuationCancellationRequiresQueryRebuild = true;
      dismissAllPending(reason, 'deny');
      discardActiveContinuation(reason);
      inputQueue.clear();
      inputQueue.end();
      recordCanceledQueryClose(query, reason);
      runningBackgroundTasks.clear();
      clearPendingBashContinuations();
      terminalBackgroundTaskIds.clear();
      clearPendingTools();
      clearUpstreamResponseIdle();
      if (turnInFlight) {
        turnInFlight = false;
        emitTurnBoundary(reason);
      }
    };
    async function applyRouteEffort(model: string, effort: Effort, providerId: string | null): Promise<void> {
      const sdkEffort = getSdkEffortForModel(model, effort, providerId);
      if (!sdkEffort) return;
      const appliedEffort = await applyClaudeEffortFlagSettings(
        q, sdkEffort, getSdkMaxEffortFallbackForModel(model, providerId),
      );
      log.debug('applied route effort', { model, effort, sdk: appliedEffort, downgraded: appliedEffort !== sdkEffort });
    }
    async function replayRuntimeDrift(snapshot: QueryRuntimeSnapshot, label: string, signal?: AbortSignal): Promise<void> {
      for (let pass = 0; pass < 5; pass += 1) {
        if (signal?.aborted) return;
        let replayed = false;
        if (mutableModel !== snapshot.model) {
          replayed = true;
          const targetModel = mutableModel;
          try {
            await q.applyFlagSettings({
              availableModels: currentAvailableSdkModels(targetModel),
            });
            if (signal?.aborted) return;
            await q.setModel(sdkModelFor(targetModel));
            if (signal?.aborted) return;
            snapshot.model = targetModel;
            log.debug(`${label}: replayed setModel`, { model: targetModel });
            const targetEffort = mutableEffort;
            const targetProviderId = mutableProviderId;
            await applyRouteEffort(targetModel, targetEffort, targetProviderId);
            snapshot.effort = targetEffort;
            snapshot.providerId = targetProviderId;
          } catch (e) {
            log.warn(`${label}: replay setModel failed`, { error: String(e) });
          }
        }
        if (signal?.aborted) return;
        if (mutableEffort !== snapshot.effort || mutableProviderId !== snapshot.providerId) {
          replayed = true;
          const targetEffort = mutableEffort;
          const targetProviderId = mutableProviderId;
          try {
            await applyRouteEffort(mutableModel, targetEffort, targetProviderId);
            log.debug(`${label}: replayed setEffort`, { effort: targetEffort });
          } catch (e) {
            log.warn(`${label}: replay setEffort failed`, { error: String(e) });
          }
          snapshot.effort = targetEffort;
          snapshot.providerId = targetProviderId;
        }
        if (signal?.aborted) return;
        if (mutableFastMode !== snapshot.fastMode) {
          replayed = true;
          const targetFastMode = mutableFastMode;
          try {
            await q.applyFlagSettings({ fastMode: targetFastMode });
            log.debug(`${label}: replayed setFastMode`, { fastMode: targetFastMode });
          } catch (e) {
            log.warn(`${label}: replay setFastMode failed`, { error: String(e) });
          }
          snapshot.fastMode = targetFastMode;
        }
        if (signal?.aborted) return;
        const sdkMode = currentTurnSdkPermissionMode();
        if (sdkMode !== confirmedSdkPermissionMode()) {
          replayed = true;
          const targetSdkMode = sdkMode;
          try {
            await requestSdkPermissionMode(q, targetSdkMode);
            log.debug(`${label}: replayed setPermissionMode`, { sdkMode: targetSdkMode });
          } catch (e) {
            log.warn(`${label}: replay setPermissionMode failed`, { error: String(e) });
          }
        }
        if (!replayed) return;
      }
      log.warn(`${label}: runtime drift kept changing while replaying; leaving remaining drift to the next setter/rebuild`);
    }
    async function rebuildCancelledContinuationQuery(
      signal?: AbortSignal,
      options?: { queueCompactBridge?: boolean },
    ): Promise<boolean> {
      while (cancellationRebuildGate) {
        await cancellationRebuildGate;
      }
      if (!continuationCancellationRequiresQueryRebuild) return false;

      let releaseCancellationRebuildGate: (() => void) | undefined;
      cancellationRebuildGate = new Promise<void>((resolve) => {
        releaseCancellationRebuildGate = resolve;
      });
      try {
        const staleQuery = q;
        const runtimeSnapshot: QueryRuntimeSnapshot = {
          model: mutableModel,
          providerId: mutableProviderId,
          effort: mutableEffort,
          fastMode: mutableFastMode,
        };
        acceptingRebuiltSend = true;
        inputQueue.end();
        inputQueue = createAsyncQueue<SdkUserInput>();
        abortController = new AbortController();
        runtimeState.lastResultUsageAggregate = null;
        runtimeState.settledProxyUsage = undefined;
        rewindTransitionQueries.add(staleQuery);
        const recordedClose = canceledQueryClosePromises.get(staleQuery);
        if (recordedClose) {
          try {
            await recordedClose;
          } catch (error) {
            log.warn('cancelled continuation query close rejected before rebuild', { error: String(error) });
          }
        } else {
          try {
            await Promise.resolve(staleQuery.close());
          } catch (e) {
            log.warn('cancelled continuation query close threw before rebuild', { error: String(e) });
          }
        }
        try {
          q = await buildQuery({
            permissionMode: currentTurnSdkPermissionMode(),
            fresh: true,
          });
          if (signal?.aborted) {
            inputQueue.end();
            const cancelledQuery = q;
            rewindTransitionQueries.add(cancelledQuery);
            try {
              await Promise.resolve(cancelledQuery.close());
            } catch (e) {
              log.warn('cancelled continuation rebuild close threw after send cancellation', {
                error: String(e),
              });
            }
            if (appliedHostMcp?.query === cancelledQuery) closeAllAppliedHostMcpServers();
            throw new Error('Claude send cancelled before acceptance');
          }
          startForwardLoop(q);
          notifySupportedModels(q);
          await replayRuntimeDrift(runtimeSnapshot, 'cancelled continuation rebuild');
          const skipCompactBridge = options?.queueCompactBridge === false;
          const bridgeCompactQueued = skipCompactBridge
            ? false
            : queueAutoCompactBridge('cancellation');
          continuationCancellationRequiresQueryRebuild = skipCompactBridge
            ? shouldRearmAutoCompactAfterRewindControl()
            : false;
          return bridgeCompactQueued;
        } finally {
          acceptingRebuiltSend = false;
        }
      } finally {
        cancellationRebuildGate = null;
        releaseCancellationRebuildGate?.();
      }
    }
    const warnIfRemoteDesktopAttachment = (content: UserMessage['content']): void => {
      if (!opts.remoteHostId || !Array.isArray(content)) return;
      const hasDesktopLocalAttachment = content.some(
        (block) => block.type === 'file'
          || block.type === 'mention'
          || (block.type === 'image' && block.pathOrigin === 'desktop-host'),
      );
      if (!hasDesktopLocalAttachment) return;
      log.warn('cc remote: local attachment not accessible on remote session', {
        sessionId: opts.sessionId,
        hostId: opts.remoteHostId,
      });
      eventQueue.push({
        type: 'error',
        data: {
          message: '[REMOTE_LOCAL_ATTACHMENT_UNSUPPORTED] Local file attachments are not accessible on remote sessions. Paste content directly instead.',
          isTerminal: false,
        },
        source: 'claude-code',
      });
    };
    const requireNativeModel = Symbol('requireNativeModel');
    const emptyBackgroundTasks = Object.freeze([]) as unknown as ReturnType<
      NonNullable<AgentSessionHandle['listBackgroundTasks']>
    >;

    const handle: AgentSessionHandle = {
      disabledSkillPaths: disabledSkillSnapshot,
      appliedClaudeToolSearch: opts.remoteHostId ? undefined : env.ENABLE_TOOL_SEARCH,
      getAutoReviewOwner: () => usesNativeClaudeAutoReview() && !activeTurnPermissionPolicy ? 'native' : 'cindy',
      reviewAutoPermissionAction: async (action) => {
        const decision = await reviewAutoAction(
          action,
          [opts.workingDir, ...mutableExtraDirs, ...mutableWritableDirs],
          [opts.workingDir, ...mutableWritableDirs],
          opts.remoteHostId ? 'linux' : process.platform,
          false,
          false,
          { confirmEachCall: true },
        );
        if (decision.unavailable) autoReviewUnavailableNotice.notify(decision);
        return decision;
      },
      get id() { return durableSdkSessionId ?? '<pending>'; },
      get requestSessionId() { return sdkSessionId ?? '<pending>'; },
      agentKind: 'claude-code',
      get model() { return mutableModel; },

      async applyHostedRuntimeSelection(model, { providerId, effort, fastMode }) {
        const query = q;
        const assertLiveQuery = () => {
          if (closed || reviewMode || query !== q || controlRequestsBlocked()) {
            throw new Error('Claude could not confirm settings on the current native session');
          }
        };
        assertLiveQuery();
        if (fastMode === 'ultrafast' || (fastMode && opts.fastModePolicy?.isAllowed() === false)) {
          throw new Error('Claude cannot apply the requested Fast setting');
        }
        const sdkEffort = effort === null ? undefined : getSdkEffortForModel(model, effort, providerId);
        if (effort !== null && sdkEffort !== clampEffortForClaude(effort)) {
          throw new Error('Claude cannot apply the requested effort');
        }
        const options = { providerId, [requireNativeModel]: true as const };
        await handle.setModel!(model, options);
        assertLiveQuery();
        if (sdkEffort !== undefined) {
          const applied = await applyClaudeEffortFlagSettings(query, sdkEffort, getSdkMaxEffortFallbackForModel(model, providerId));
          if (applied !== sdkEffort) throw new Error('Claude applied a different effort than requested');
        }
        assertLiveQuery();
        await query.applyFlagSettings({ fastMode });
        assertLiveQuery();
        if (effort !== null) mutableEffort = effort;
        mutableFastMode = fastMode;
        return { model, effort, fastMode };
      },

      validateSendOptions(sendOpts: SendOptions) {
        if (sendOpts.toolsDisabled && opts.remoteHostId) {
          throw new Error('Host text-only turns require a local Claude runtime with execution hooks.');
        }
        if (
          sendOpts.turnPermissionPolicy &&
          (mutablePermissionMode === 'acceptEdits' ||
            mutablePermissionMode === 'bypassPermissions')
        ) {
          throw new TurnPermissionPolicyUnsupportedError(
            'claude-code',
            mutablePermissionMode,
          );
        }
      },

      async send(message: UserMessage, sendOpts?: SendOptions) {
        const unapprovedBeforeMessage = unapprovedActionSequence;
        while (idleResumeRebuildGate || planModeEntering()) {
          await (idleResumeRebuildGate ?? planModeEntry?.settled);
        }
        if (
          activeQueryDirectoryGeneration !== autoReviewDirectoryGeneration
          && !pendingRewindTo
          && !activeBridgeRewindResumeAt
          && durableSdkSessionId
        ) {
          pendingRewindTo = durableSdkSessionId;
          extraDirsRebuildAttempted = true;
        } else if (
          activeQueryModelEnvGeneration !== modelEnvGeneration
          && !pendingRewindTo
          && !activeBridgeRewindResumeAt
          && durableSdkSessionId
        ) {
          pendingRewindTo = durableSdkSessionId;
        } else if (
          extraDirsCopyFallbackEnabled
          && extraDirsRebuildAttempted
          && activeQueryDirectoryGeneration !== autoReviewDirectoryGeneration
        ) {
          log.warn('Claude extraDirs copy fallback is gated off; resume+fork rebuild remains the only path');
        }
        if (sendOpts?.signal?.aborted) {
          throw new Error('Claude send cancelled before acceptance');
        }
        if (sendOpts) handle.validateSendOptions?.(sendOpts);
        let rollbackUnacceptedFork: (() => void) | undefined;
        let bridgeCompactQueued = false;
        if (
          continuationCancellationRequiresQueryRebuild &&
          pendingRewindTo === undefined &&
          activeBridgeRewindResumeAt === undefined
        ) {
          bridgeCompactQueued = await rebuildCancelledContinuationQuery(sendOpts?.signal);
          if (sendOpts?.signal?.aborted) {
            if (bridgeCompactQueued) finishSendBeforeUserInput('send_cancelled_before_acceptance');
            throw new Error('Claude send cancelled before acceptance');
          }
        }
        if (!pendingRewindTo && !activeBridgeRewindResumeAt) assertQueryAcceptsInput();
        const nextToolsDisabled = sendOpts?.toolsDisabled === true;
        if (turnInFlight && activeToolsDisabled !== nextToolsDisabled) {
          if (bridgeCompactQueued) finishSendBeforeUserInput('send_failed_before_user_input');
          throw new Error('Cannot change the tool policy while a Claude turn is active.');
        }
        activeTurnPermissionPolicy = sendOpts?.turnPermissionPolicy ?? null;
        activeToolsDisabled = nextToolsDisabled;
        if (sendOpts?.logTitle !== undefined) lastSendTitle = sendOpts.logTitle;
        planTurnActive = false;
        planTurnPreserveArmed = false;
        const requestedPlanTurn = sendOpts?.planMode ?? mutablePlanMode;
        if (requestedPlanTurn) {
          const consumedSelection = mutablePlanMode ? planSelectionGeneration : null;
          planTurnActive = true;
          planTurnPreserveArmed = sendOpts?.preservePlanMode === true;
          if (!sdkPlanConfirmed() && !controlRequestsBlocked()) {
            try {
              await enterSdkPlanMode();
            } catch (e) {
              if (canceledBridgeQueries.has(q)) {
                planTurnActive = false;
                planTurnPreserveArmed = false;
                throw new Error(sendOpts?.signal?.aborted
                  ? 'Claude send cancelled before acceptance'
                  : 'Claude could not confirm its permission mode; send the message again');
              }
              log.warn('deferred plan-mode SDK switch failed — sending as a normal turn', { error: String(e) });
            }
          }
          if (sendOpts?.signal?.aborted) {
            planTurnActive = false;
            planTurnPreserveArmed = false;
            if (bridgeCompactQueued) finishSendBeforeUserInput('send_cancelled_before_acceptance');
            const sdkMode = turnInFlight ? currentTurnSdkPermissionMode() : effectiveSdkPermissionMode();
            if (!closed && !controlRequestsBlocked() && confirmedSdkPermissionMode() !== sdkMode) {
              void requestSdkPermissionMode(q, sdkMode).catch((e) => {
                log.warn('cancelled plan send setPermissionMode failed', { error: String(e) });
              });
            }
            throw new Error('Claude send cancelled before acceptance');
          }
          if (
            !sendOpts?.preservePlanMode &&
            mutablePlanMode &&
            consumedSelection === planSelectionGeneration
          ) {
            mutablePlanMode = false;
            eventQueue.push({ type: 'plan_mode_changed', data: { enabled: false }, source: 'claude-code' });
          }
        } else if (
          !controlRequestsBlocked()
          && confirmedSdkPermissionMode() !== toSdkPermissionMode(mutablePermissionMode)
        ) {
          try {
            await requestSdkPermissionMode(q, toSdkPermissionMode(mutablePermissionMode));
          } catch (e) {
            log.warn('permission mode sync before a normal turn failed', { error: String(e) });
          }
        }
        log.debug('send ▶ user message', {
          model: mutableModel,
          effort: mutableEffort,
          permissionMode: mutablePermissionMode,
          sdkSessionId,
          logTitle: lastSendTitle,
          pendingRewindTo: pendingRewindTo ?? '<none>',
          activeBridgeRewindResumeAt: activeBridgeRewindResumeAt ?? '<none>',
        });

        let runtimeReplaySnapshot: QueryRuntimeSnapshot | undefined;
        let rewindReplay: AbortController | undefined;
        let replaySignal = sendOpts?.signal;
        async function replayRewindSettings(snapshot: QueryRuntimeSnapshot, label: string): Promise<void> {
          const signal = replaySignal;
          if (!rewindReplay || !signal) return replayRuntimeDrift(snapshot, label);
          if (signal.aborted) return;
          activeRewindReplay = rewindReplay;
          activeRewindSendOpts = sendOpts;
          let resume!: () => void;
          const cancelled = new Promise<void>(resolve => { resume = resolve; });
          const onAbort = () => {
            if (!bridgeStateActive()) rollbackUnacceptedFork?.();
            resume();
          };
          signal.addEventListener('abort', onAbort, { once: true });
          try {
            await Promise.race([replayRuntimeDrift(snapshot, label, signal), cancelled]);
          } finally {
            signal.removeEventListener('abort', onAbort);
            if (activeRewindReplay === rewindReplay) activeRewindReplay = undefined;
            if (activeRewindSendOpts === sendOpts) activeRewindSendOpts = undefined;
          }
        }
        function finishSendBeforeUserInput(reason: string, error?: unknown): void {
          if (
            bridgeCompactQueued &&
            !canceledBridgeQueries.has(q) &&
            bridgeStateActive()
          ) {
            log.warn('send failed after bridge /compact injection — canceling bridge query and preserving rewind resume point', {
              error: error === undefined ? undefined : String(error),
              queuedBridgeTurns,
              activeBridgeRewindResumeAt,
            });
            const abandonedBridgeKind = activeBridgeKind;
            const abandonedRewindResumeAt = activeBridgeRewindResumeAt;
            restoreBridgeAutoCompactSnapshot('bridge_send_abandoned');
            autoCompactController?.onCompactCanceled('bridge_send_abandoned');
            const suppressedDoneData = takeBridgeSuppressedDoneData();
            const steerDoneData = takeDiscardedSteerDoneData();
            lastSteerTurnGeneration = null;
            clearBridgeState();
            inputQueue.clear();
            try {
              inputQueue.end();
            } catch (endError) {
              log.warn('send failed after bridge /compact injection: inputQueue.end threw', { error: String(endError) });
            }
            canceledBridgeQueries.add(q);
            recordCanceledQueryClose(q, 'bridge send abandoned');
            turnInFlight = false;
            sendInAcceptPhase = false;
            turnState.interruptRequested = false;
            clearPendingTools();
            acceptingRebuiltSend = false;
            preserveBridgeRetryTarget(abandonedBridgeKind, abandonedRewindResumeAt);
            emitTurnBoundary(
              'bridge_send_abandoned',
              steerDoneData ? { ...(suppressedDoneData ?? {}), ...steerDoneData } : suppressedDoneData,
              false,
              sendOpts,
            );
            rollbackUnacceptedFork?.();
            return;
          }
          if (!turnInFlight) {
            rollbackUnacceptedFork?.();
            return;
          }
          log.debug('send cancelled before user input was accepted — closing synthetic turn', {
            reason,
            error: error === undefined ? undefined : String(error),
          });
          const queryCanceled = canceledBridgeQueries.has(q) || Boolean(rollbackUnacceptedFork);
          const steerDoneData = queryCanceled ? takeDiscardedSteerDoneData() : undefined;
          if (queryCanceled) lastSteerTurnGeneration = null;
          turnInFlight = false;
          sendInAcceptPhase = false;
          turnState.interruptRequested = false;
          clearPendingTools();
          acceptingRebuiltSend = false;
          clearUpstreamResponseIdle();
          if (stopTerminalEmittedGeneration !== turnState.generation) {
            emitTurnBoundary(reason, steerDoneData, false, sendOpts);
          } else {
            emitDiscardedSteersStatusIfNeeded(steerDoneData);
          }
          rollbackUnacceptedFork?.();
        }
        const initialDirectoryRebuild =
          !durableSdkSessionId && activeQueryDirectoryGeneration !== autoReviewDirectoryGeneration;
        if (pendingRewindTo || activeBridgeRewindResumeAt || initialDirectoryRebuild) {
          const resumeAt = pendingRewindTo ?? activeBridgeRewindResumeAt;
          if (!resumeAt && !initialDirectoryRebuild) {
            throw new Error('Claude rewind rebuild missing resume target');
          }
          const directoryGrantRebuild =
            initialDirectoryRebuild || pendingRewindTo === durableSdkSessionId;
          log.debug('send ▶ pendingRewindTo detected — rebuilding sdkQuery with 三件套', {
            resumeSessionAt: directoryGrantRebuild ? undefined : resumeAt,
            resumeSdkSid: durableSdkSessionId,
            directoryGrantRebuild,
          });
          inputQueue.end();
          inputQueue = createAsyncQueue<SdkUserInput>();
          queryCommandGates.get(q)?.retire('query-replaced');
          abortController = new AbortController();
          runtimeState.lastResultUsageAggregate = null;
          runtimeState.settledProxyUsage = undefined;
          const snapModel = mutableModel;
          const snapProviderId = mutableProviderId;
          const snapEffort = mutableEffort;
          const snapFastMode = mutableFastMode;
          const snapSdkPermissionMode = currentTurnSdkPermissionMode();
          if (directoryGrantRebuild) {
            rewindTransitionQueries.add(q);
            try {
              await q.close();
            } catch (e) {
              log.warn('rewind rebuild: q.close threw', { error: String(e) });
            }
          }
          const forkSourceId = durableSdkSessionId;
          const sourceSdkSessionId = sdkSessionId;
          for (;;) {
            q = await buildQuery({
              ...(directoryGrantRebuild ? {} : { resumeSessionAt: resumeAt }),
              ...(!initialDirectoryRebuild && (!opts.remoteHostId || !directoryGrantRebuild)
                ? { forkSession: true }
                : {}),
              permissionMode: snapSdkPermissionMode,
            });
            if (sendOpts?.signal?.aborted || closed) break;
            if (resolveMaxOutputTokens(mutableModel) === appliedMaxOutputTokens
              && await midConversationSystemFallbackFor(sdkModelFor(mutableModel), midConversationSystemProviderId)
                === appliedMidConversationSystemFallback) break;
            rewindTransitionQueries.add(q);
            unacceptedForks.delete(q);
            try { q.close(); } catch (e) {
              log.warn('model env drift: closing superseded rebuild failed', { error: String(e) });
            }
            inputQueue.end();
            inputQueue = createAsyncQueue<SdkUserInput>();
            abortController = new AbortController();
            sdkSessionId = sourceSdkSessionId;
          }
          const rebuiltQuery = q;
          const forkDestinationId = sdkSessionId;
          rollbackUnacceptedFork = () => {
            rollbackUnacceptedFork = undefined;
            if (!forkSourceId || q !== rebuiltQuery || sdkSessionId !== forkDestinationId) return;
            if (!canceledBridgeQueries.has(rebuiltQuery)) {
              canceledBridgeQueries.add(rebuiltQuery);
              recordCanceledQueryClose(rebuiltQuery, 'unaccepted fork');
            }
            releaseRequestSessions();
            inputQueue.clear();
            inputQueue.end();
            sdkSessionId = forkSourceId;
            unacceptedForks.delete(rebuiltQuery);
            pendingRewindTo = directoryGrantRebuild ? forkSourceId : resumeAt;
            acceptingRebuiltSend = false;
            clearBridgeState();
          };
          if (sendOpts?.signal?.aborted) {
            rollbackUnacceptedFork();
            throw new Error('Claude send cancelled before acceptance');
          }
          startForwardLoop(q);
          acceptingRebuiltSend = true;
          pendingRewindTo = undefined;
          clearBridgeState();
          runtimeReplaySnapshot = {
            model: snapModel,
            providerId: snapProviderId,
            effort: snapEffort,
            fastMode: snapFastMode,
          };
          if (!directoryGrantRebuild && forkSourceId && unacceptedForks.has(rebuiltQuery)) {
            rewindReplay = new AbortController();
            replaySignal = replaySignal ? AbortSignal.any([replaySignal, rewindReplay.signal]) : rewindReplay.signal;
          }
          await replayRewindSettings(runtimeReplaySnapshot, 'rewind rebuild');
          if (replaySignal?.aborted) {
            rollbackUnacceptedFork?.();
            if (rewindReplay) throw new TurnDispatchCancelledError('Claude send cancelled before acceptance');
            throw new Error('Claude send cancelled before acceptance');
          }
          if (resumeAt) bridgeCompactQueued = queueAutoCompactBridge('rewind', resumeAt);
        }

        beginNewTurn(mutableFastMode ? 'priority' : 'standard');
        lastExplicitSendGeneration = turnState.generation;
        if (hasPendingBashContinuation()) {
          pendingBashContinuationBehindTurn = true;
          pendingBashContinuationUntil = 0;
        }
        resetToolLoopGuards();
        sendInAcceptPhase = true;
        turnInFlight = true;
        const turnStartPick = pickTurnStartStatus(sendOpts?.userName, oneShotTipState);
        if (turnStartPick.oneShotId) {
          const id = turnStartPick.oneShotId;
          oneShotTipState.displayed.set(id, (oneShotTipState.displayed.get(id) ?? 0) + 1);
          oneShotTipState.pity.delete(id);
        }
        eventQueue.push({
          type: 'status',
          data: {
            status: turnStartPick.text,
            ...usageTracker.snapshot(),
            isRunning: true,
          },
          source: 'claude-code',
        });
        if (acceptingRebuiltSend) {
          acceptingRebuiltSend = false;
          if (runtimeReplaySnapshot) {
            await replayRewindSettings(runtimeReplaySnapshot, 'rewind accept');
          }
          if (replaySignal?.aborted) {
            finishSendBeforeUserInput('send_cancelled_before_acceptance');
            const terminalEvent =
              lastTurnBoundary?.generation === turnState.generation ? lastTurnBoundary.event : undefined;
            if (rewindReplay) {
              throw new TurnDispatchCancelledError('Claude send cancelled before acceptance', { terminalEvent });
            }
            throw new Error('Claude send cancelled before acceptance');
          }
        }
        let userInputAccepted = false;
        try {
          if (reviewMode) {
            await assertReviewMessageContentPaths(
              message.content,
              opts.workingDir,
              reviewReadGrants,
            );
          } else if (readOnlyTools) {
            message = {
              ...message,
              content: await confineReadOnlyMessageContent(message.content, opts.workingDir, reviewReadGrants),
            };
          }
          const pinnedSkill = sendOpts?.[PINNED_SKILL_INVOCATION];
          let providerContent = message.content;
          if (pinnedSkill) {
            if (typeof providerContent !== 'string') {
              throw new Error('Pinned Claude Skill invocation must be text-only.');
            }
            providerContent = await preparePinnedClaudeSkillInvocation(
              providerContent,
              pinnedSkill,
            );
          }
          const invalidImageNotices: string[] = [];
          const content = await toClaudeSdkContent(
            withLibraryNativeReadContext(providerContent, mutableLibraryRoot, activeQueryReadonlyDirs),
            undefined,
            !opts.remoteHostId,
            notice => invalidImageNotices.push(notice),
          );
          if (sendOpts?.signal?.aborted) {
            throw new Error('Claude send cancelled before acceptance');
          }
          warnIfRemoteDesktopAttachment(message.content);
          const sdkInput: SdkUserInput = {
            type: 'user',
            message: { role: 'user', content },
            parent_tool_use_id: null,
            ...(sendOpts?.messageUuid ? { uuid: sendOpts.messageUuid } : {}),
          };
          assertQueryAcceptsInput();
          const accepted = inputQueue.push(sdkInput);
          if (!accepted) {
            throw new Error('Claude input queue is closed');
          }
          userInputAccepted = true;
          clearUnapprovedActions(unapprovedBeforeMessage, sendOpts);
          autoCompactController?.onUserInputAccepted();
          for (const message of invalidImageNotices) {
            eventQueue.push({ type: 'error', data: { message, isTerminal: false }, source: 'claude-code' });
          }
          rollbackUnacceptedFork = undefined;
          if (unacceptedForks.delete(q) && sdkSessionId) {
            durableSdkSessionId = sdkSessionId;
            if (publishedSdkSessionId !== sdkSessionId) {
              publishedSdkSessionId = sdkSessionId;
              eventQueue.push({ type: 'session_id', data: sdkSessionId, source: 'claude-code' });
            }
          }
          activeCapabilitySelectionText = userMessageTextForCapabilityRouting(message.content);
          setAutoReviewIntent(appendAutoReviewUserIntent(priorAutoReviewIntent(), message.content, sendOpts), { authority: autoReviewContext() }, isAutoReviewNewUserInput(sendOpts));
          replayableUserInput = sdkInput;
          sendInAcceptPhase = false;
          armUpstreamResponseIdle();
        } catch (e) {
          if (
            bridgeCompactQueued &&
            !canceledBridgeQueries.has(q) &&
            bridgeStateActive()
          ) {
            finishSendBeforeUserInput('bridge_send_abandoned', e);
          } else if (sendOpts?.signal?.aborted) {
            finishSendBeforeUserInput('send_cancelled_before_acceptance', e);
          } else if (!userInputAccepted) {
            finishSendBeforeUserInput('send_failed_before_user_input', e);
          }
          throw e;
        }
      },
      async steer(message: UserMessage, sendOpts?: SendOptions) {
        const unapprovedBeforeMessage = unapprovedActionSequence;
        if (sendOpts?.signal?.aborted) {
          throw new Error('Claude steer cancelled before acceptance');
        }
        if (sendOpts?.logTitle !== undefined) lastSendTitle = sendOpts.logTitle;
        if (!hasSteerableTurn()) {
          throw new Error('No active Claude turn to steer');
        }
        log.debug('steer ▶ user message', {
          model: mutableModel,
          effort: mutableEffort,
          permissionMode: mutablePermissionMode,
          sdkSessionId,
          logTitle: lastSendTitle,
        });

        if (reviewMode) {
          await assertReviewMessageContentPaths(
            message.content,
            opts.workingDir,
            reviewReadGrants,
          );
        } else if (readOnlyTools) {
          message = {
            ...message,
            content: await confineReadOnlyMessageContent(message.content, opts.workingDir, reviewReadGrants),
          };
        }
        const invalidImageNotices: string[] = [];
        const content = await toClaudeSdkContent(
          message.content,
          undefined,
          !opts.remoteHostId,
          notice => invalidImageNotices.push(notice),
        );
        if (sendOpts?.signal?.aborted) {
          throw new Error('Claude steer cancelled before acceptance');
        }
        if (!hasSteerableTurn()) {
          throw new Error('No active Claude turn to steer');
        }
        warnIfRemoteDesktopAttachment(message.content);
        assertQueryAcceptsInput();
        const accepted = inputQueue.push({
          type: 'user',
          message: { role: 'user', content },
          parent_tool_use_id: null,
          ...(sendOpts?.messageUuid ? { uuid: sendOpts.messageUuid } : {}),
        });
        if (!accepted) {
          throw new Error('No active Claude turn to steer: input queue is closed');
        }
        clearUnapprovedActions(unapprovedBeforeMessage, sendOpts);
        for (const message of invalidImageNotices) {
          eventQueue.push({ type: 'error', data: { message, isTerminal: false }, source: 'claude-code' });
        }
        lastSteerTurnGeneration = turnState.generation;
        if (sendOpts?.messageUuid) {
          unconsumedSteeredMessageUuids.push(sendOpts.messageUuid);
        }
        const awaitingClaim = activeContinuationClaim();
        if (awaitingClaim?.state === 'awaiting') {
          awaitingClaim.asyncAnswer = true;
        } else if (sendOpts?.[ASYNC_QUESTION_ANSWER]) queuedAsyncAnswer = true;
        appendActiveCapabilitySelectionText(
          userMessageTextForCapabilityRouting(message.content),
        );
        setAutoReviewIntent(appendAutoReviewUserIntent(priorAutoReviewIntent(), message.content, sendOpts), undefined, isAutoReviewNewUserInput(sendOpts));
        armUpstreamResponseIdle();
      },

      async requestGracefulStop(stopOpts) {
        if (canceledBridgeQueries.has(q)) {
          throw new Error('Claude query is no longer active');
        }
        const awaitingContinuation = activeContinuationClaim();
        if (!turnInFlight && awaitingContinuation?.state !== 'awaiting') {
          throw new Error('No active Claude turn to stop');
        }
        const generation = turnState.generation;
        turnState.interruptRequested = true;
        turnState.interruptGeneration = generation;
        autoReviewDecisionCache.clear();
        cancelIdleHostAutoCompact('host_auto_compact_graceful_stop');
        dismissAllPending('graceful_stop', 'deny');
        const wakeIds = runningWakeTaskIds();
        const stoppingQuery = q;
        const finishStop = beginUserStop(stoppingQuery);
        try {
          const stopRequests = stopRunningWakeBackgroundTasks('graceful_stop');
          await waitForGracefulStopStep(Promise.resolve().then(() => stoppingQuery.interrupt()), stopOpts?.signal);
          const { fulfilledWakeIds, rejectedWakeIds } = await waitForGracefulStopStep(
            settleWakeStopRequests(stopRequests),
            stopOpts?.signal,
          );
          if (turnState.generation !== generation) return;
          const fulfilledWakeIdSet = new Set(fulfilledWakeIds);
          const unconfirmedWakeIds = runningWakeTaskIds().filter(
            (taskId) => !fulfilledWakeIdSet.has(taskId),
          );
          if (
            stopRequests.length !== wakeIds.length ||
            rejectedWakeIds.length > 0 ||
            unconfirmedWakeIds.length > 0
          ) {
            throw new Error('Claude graceful stop could not confirm all background task stops');
          }
          clearPendingBashContinuations();
          const stoppedClaim = markWakeTasksStopped(fulfilledWakeIds, 'graceful_stop');
          const cancelledContinuation =
            stoppedClaim ?? cancelActiveContinuation('graceful_stop');
          if (cancelledContinuation) {
            retireContinuationTasks(cancelledContinuation);
            emitCancelledContinuationBoundary(cancelledContinuation, 'graceful_stop');
          }
        } catch (error) {
          if (turnState.generation === generation) turnState.interruptRequested = false;
          throw error;
        } finally {
          finishStop();
        }
      },

      async abort() {
        const repeatsRejectedStop = turnStop?.generation === turnState.generation && turnStop.rejected && !turnStop.turnEnded;
        if (turnStop?.pending === 0 && !repeatsRejectedStop) turnStop.rejected = false;
        turnState.rejectedSubscriptionWindows = undefined;
        const bashStopGeneration = lastExplicitSendGeneration;
        clearUpstreamResponseIdle();
        clearPendingTools();
        activeRewindReplay?.abort();
        if (canceledBridgeQueries.has(q)) {
          if (turnStop) turnStop.rejected = false;
          const steerDoneData = takeDiscardedSteerDoneData();
          lastSteerTurnGeneration = null;
          emitDiscardedSteersStatusIfNeeded(steerDoneData);
          log.debug('abort ignored because bridge query was already canceled');
          return;
        }
        if (turnInFlight && bridgeStateActive()) {
          const abortedBridgeKind = activeBridgeKind;
          const abortedRewindResumeAt = activeBridgeRewindResumeAt;
          log.info('abort during bridge turn — closing query and preserving rewind resume point', {
            queuedBridgeTurns,
            queuedInput: inputQueue.pending,
            activeBridgeRewindResumeAt,
          });
          restoreBridgeAutoCompactSnapshot('bridge_aborted');
          autoCompactController?.onCompactCanceled('bridge_aborted');
          const suppressedDoneData = takeBridgeSuppressedDoneData();
          const discardedBridgeSteers = unconsumedSteeredMessageUuids;
          unconsumedSteeredMessageUuids = [];
          lastSteerTurnGeneration = null;
          clearBridgeState();
          inputQueue.clear();
          try {
            inputQueue.end();
          } catch (e) {
            log.warn('abort during bridge turn: inputQueue.end threw', { error: String(e) });
          }
          canceledBridgeQueries.add(q);
          recordCanceledQueryClose(q, 'bridge aborted');
          const cancelledContinuation = cancelActiveContinuation('bridge_aborted');
          if (!cancelledContinuation) settleActiveContinuation('bridge_aborted');
          runningBackgroundTasks.clear();
          clearPendingBashContinuations();
          terminalBackgroundTaskIds.clear();
          turnInFlight = false;
          sendInAcceptPhase = false;
          turnState.interruptRequested = false;
          preserveBridgeRetryTarget(abortedBridgeKind, abortedRewindResumeAt);
          emitTurnBoundary(
            'bridge_aborted',
            {
              ...suppressedDoneData,
              ...(discardedBridgeSteers.length > 0 && { discardedSteerMessageUuids: discardedBridgeSteers }),
              replyInterrupted: true,
            },
            cancelledContinuation !== null,
          );
          return;
        }
        cancelIdleHostAutoCompact('host_auto_compact_aborted');
        const awaitingContinuationAtUserStop = activeContinuationClaim();
        const foregroundWasInFlight = turnInFlight;
        const stopsRunningTurn = foregroundWasInFlight || repeatsRejectedStop || awaitingContinuationAtUserStop?.state === 'awaiting';
        if (stopsRunningTurn) {
          turnState.interruptRequested = true;
          turnState.interruptGeneration = turnState.generation;
        }
        const stop = turnStop?.generation === turnState.generation
          ? turnStop : { generation: turnState.generation, pending: 0, confirmed: 0, rejected: false, turnEnded: false };
        turnStop = stop;
        if (stopsRunningTurn) stop.turnEnded = false;
        if (!sendInAcceptPhase) {
          clearPendingTools();
        }
        const stopRequests = stopRunningWakeBackgroundTasks('user_stop');
        const hasPendingSteeredInput = lastSteerTurnGeneration !== null;
        if (hasPendingSteeredInput) {
          stop.rejected = false;
          void settleWakeStopRequests(stopRequests);
          const cancelledQuery = q;
          const cancelledContinuation = cancelActiveContinuation('user_stop');
          const steerDoneData = takeDiscardedSteerDoneData();
          log.info('abort with pending steered input — closing query so buffered steer cannot start a new turn', {
            generation: turnState.generation,
            lastSteerTurnGeneration,
            queuedInput: inputQueue.pending,
            discardedSteers: Array.isArray(steerDoneData?.discardedSteerMessageUuids)
              ? steerDoneData.discardedSteerMessageUuids.length
              : 0,
          });
          canceledBridgeQueries.add(cancelledQuery);
          continuationCancellationGeneration = turnState.generation;
          continuationCancellationRequiresQueryRebuild = true;
          lastSteerTurnGeneration = null;
          if (cancelledContinuation) {
            retireContinuationTasks(cancelledContinuation);
            emitCancelledContinuationBoundary(cancelledContinuation, 'user_stop', steerDoneData);
          } else if (foregroundWasInFlight && !sendInAcceptPhase) {
            emitTurnBoundary('user_stop_steered_query', { ...steerDoneData, replyInterrupted: true });
          } else {
            emitDiscardedSteersStatusIfNeeded(steerDoneData);
          }
          inputQueue.clear();
          try {
            inputQueue.end();
          } catch (e) {
            log.warn('user_stop steered cancellation: inputQueue.end threw', { error: String(e) });
          }
          recordCanceledQueryClose(cancelledQuery, 'user_stop steered cancellation');
          runningBackgroundTasks.clear();
          clearPendingBashContinuations();
          terminalBackgroundTaskIds.clear();
          if (!sendInAcceptPhase) turnInFlight = false;
          turnState.interruptRequested = false;
          return;
        }
        const abortingQuery = q;
        if (hasPendingSteeredInput) {
          stopRetiringQueries.add(abortingQuery);
        }
        const finishStop = beginUserStop(abortingQuery);
        const ABORT_INTERRUPT_TIMEOUT_MS = 5_000;
        let ownConfirmation = 0;
        const confirmedElsewhere = () => stop.confirmed > ownConfirmation;
        const superseded = () => turnState.generation !== stop.generation
          && (confirmedElsewhere() || canceledBridgeQueries.has(abortingQuery));
        stop.pending += 1;
        try {
          try {
            await Promise.race([
              q.interrupt(),
              new Promise<void>((_, reject) => {
                setTimeout(() => reject(new Error('INTERRUPT_TIMEOUT')), ABORT_INTERRUPT_TIMEOUT_MS).unref?.();
              }),
            ]);
          } finally {
            stop.pending -= 1;
          }
          ownConfirmation = 1;
          stop.confirmed += 1;
          if (superseded()) return;
          const { fulfilledWakeIds } = await settleWakeStopRequests(stopRequests);
          if (superseded() || canceledBridgeQueries.has(abortingQuery)) return;
          if (lastExplicitSendGeneration === bashStopGeneration) clearPendingBashContinuations();
          const stoppedClaim = markWakeTasksStopped(fulfilledWakeIds, 'user_stop');
          const cancelledContinuation = stoppedClaim ?? cancelActiveContinuation('user_stop');
          const hasUnconfirmedWakeTasks = [...runningBackgroundTasks.values()].some((info) => info.wake);
          const shouldRetireQuery =
            stopRequests.length > 0 ||
            cancelledContinuation ||
            hasUnconfirmedWakeTasks ||
            hasPendingSteeredInput;
          if (shouldRetireQuery) {
            const cancelledQuery = q;
            const steerDoneData = takeDiscardedSteerDoneData();
            lastSteerTurnGeneration = null;
            canceledBridgeQueries.add(cancelledQuery);
            continuationCancellationGeneration = turnState.generation;
            continuationCancellationRequiresQueryRebuild = true;
            if (cancelledContinuation) {
              retireContinuationTasks(cancelledContinuation);
              emitCancelledContinuationBoundary(cancelledContinuation, 'user_stop', steerDoneData);
            } else {
              log.info('closing Query after user Stop with unconfirmed wake tasks', {
                generation: turnState.generation,
              });
              if (foregroundWasInFlight && !sendInAcceptPhase) {
                emitTurnBoundary('user_stop_unconfirmed_wake_tasks', { ...steerDoneData, replyInterrupted: true });
              } else {
                emitDiscardedSteersStatusIfNeeded(steerDoneData);
              }
            }
            inputQueue.clear();
            try {
              inputQueue.end();
            } catch (e) {
              log.warn('user_stop cancellation: inputQueue.end threw', { error: String(e) });
            }
            recordCanceledQueryClose(cancelledQuery, 'user_stop cancellation');
            runningBackgroundTasks.clear();
            clearPendingBashContinuations();
            terminalBackgroundTaskIds.clear();
            if (!sendInAcceptPhase) turnInFlight = false;
          } else {
            if (!sendInAcceptPhase) turnInFlight = false;
          }
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          const settlementTimedOut = errMsg === 'INTERRUPT_TIMEOUT'
            && !canceledBridgeQueries.has(abortingQuery)
            && (turnInFlight || activeContinuationClaim()?.state === 'awaiting');
          if (superseded() || (confirmedElsewhere() && !settlementTimedOut)) {
            log.debug('late Stop failure ignored after the turn was already stopped', { error: errMsg });
            return;
          }
          if (errMsg === 'INTERRUPT_TIMEOUT') {
            const foregroundUnsettled = confirmedElsewhere() && turnInFlight && !sendInAcceptPhase;
            stop.confirmed += 1;
            log.warn('interrupt timed out during user stop — closing query', {
              sdkSessionId,
            });
            const cancelledContinuation = cancelActiveContinuation('user_stop');
            const steerDoneData = takeDiscardedSteerDoneData();
            lastSteerTurnGeneration = null;
            if (cancelledContinuation) {
              retireContinuationTasks(cancelledContinuation);
              emitCancelledContinuationBoundary(cancelledContinuation, 'user_stop', steerDoneData);
            } else if (foregroundUnsettled) {
              emitTurnBoundary('user_stop_interrupt_timeout', { ...steerDoneData, replyInterrupted: true });
            } else {
              emitDiscardedSteersStatusIfNeeded(steerDoneData);
            }
            continuationCancellationGeneration = turnState.generation;
            continuationCancellationRequiresQueryRebuild = true;
            canceledBridgeQueries.add(q);
            inputQueue.clear();
            try {
              inputQueue.end();
            } catch (ee) {
              log.warn('user_stop cancellation: inputQueue.end threw', { error: String(ee) });
            }
            recordCanceledQueryClose(q, 'user_stop interrupt timeout');
            runningBackgroundTasks.clear();
            clearPendingBashContinuations();
            terminalBackgroundTaskIds.clear();
            if (!sendInAcceptPhase) turnInFlight = false;
          } else {
            log.warn('abort threw', { error: String(e) });
            stopRetiringQueries.delete(abortingQuery);
            if (stopsRunningTurn && !stop.confirmed) stop.rejected = true;
            if (stop.pending > 0) return;
            turnState.interruptRequested = false;
            if (!sendInAcceptPhase) turnInFlight = false;
          }
        } finally {
          finishStop();
        }
      },

      wasStopRejected() {
        return turnStop?.generation === turnState.generation && turnStop.rejected && turnStop.confirmed === 0;
      },

      async stopBackgroundTask(taskId: string) {
        if (closed) return;
        if (!runningBackgroundTasks.has(taskId)) return;
        if (typeof q.stopTask !== 'function') {
          throw new Error('stopTask is not supported by the current Claude SDK or remote daemon');
        }
        await q.stopTask(taskId);
        const cancelledClaim = markWakeTasksStopped([taskId], 'user_stop_task');
        if (cancelledClaim) {
          emitCancelledContinuationBoundary(cancelledClaim, 'user_stop_task');
        }
      },

      listBackgroundTasks() {
        if (closed || runningBackgroundTasks.size === 0) return emptyBackgroundTasks;
        return Array.from(runningBackgroundTasks, ([taskId, info]) => ({
          taskId,
          ...(info.taskType ? { taskType: info.taskType } : {}),
          ...(info.toolUseId ? { toolUseId: info.toolUseId } : {}),
          ...(info.title ? { title: info.title } : {}),
          ...(info.outputFile ? { outputFile: info.outputFile } : {}),
          ...(info.commandKind ? { backgroundCommandKind: info.commandKind } : {}),
        }));
      },

      findBackgroundTaskOutputFile(taskId: string) {
        if (closed) return undefined;
        return runningBackgroundTasks.get(taskId)?.outputFile ?? endedBackgroundTaskOutputFiles.get(taskId);
      },

      countPendingWakeContinuations() {
        if (closed) return 0;
        let n = (hasPendingBashContinuation() ? 1 : 0) +
          (bashContinuationInFlight ? 1 : 0) + bashContinuationBoundaries.size;
        for (const claim of continuationClaims.values()) {
          if (claim.state === 'awaiting' || claim.state === 'active') n += 1;
        }
        return n;
      },

      isAwaitingBackgroundTasks() {
        const claim = activeContinuationClaim();
        return !turnInFlight && hasSteerableTurn() &&
          claim?.state === 'awaiting' && !claim.asyncAnswer &&
          [...claim.tasks.values()].includes('running');
      },

      beginTurnContinuationWait(continuationId?: number) {
        if (continuationId === undefined) return null;
        return continuationClaims.get(continuationId)?.state ?? null;
      },

      getTurnContinuationCancellationReason(continuationId: number) {
        return continuationClaims.get(continuationId)?.cancellationReason;
      },

      onTurnContinuationChange(
        listener: (
          continuationId: number,
          state: 'awaiting' | 'active' | 'cancelled',
          reason?: TurnContinuationCancellationReason,
        ) => void,
      ) {
        continuationListeners.add(listener);
        return () => continuationListeners.delete(listener);
      },

      async close() {
        if (closed) return waitForLocalCheckoutProcesses();
        runtimeState.settledProxyUsage = undefined;
        resetClaudeGenerationTiming(runtimeState.generation);
        discardActiveContinuation('session_closed');
        clearUpstreamResponseIdle();
        discardDeferredResumeFailure();
        resetToolLoopGuards();
        continuationListeners.clear();
        clearPendingTools();
        turnInFlight = false;
        clearBridgeState();
        closed = true;
        releaseRequestSessions();
        try {
          dismissAllPending('session_closed', 'deny');
          inputQueue.end();
          abortController.abort();
          runningBackgroundTasks.clear();
          clearPendingBashContinuations();
          terminalBackgroundTaskIds.clear();
          releaseFlagSettingsFile();
          closeAllAppliedHostMcpServers();
        } catch (e) {
          log.warn('close threw', { error: String(e) });
        }
        if (activeRemoteQuery) {
          try {
            await activeRemoteQuery.close();
          } catch (e) {
            log.warn('remoteQuery.close threw (best-effort)', { error: String(e) });
          }
        }
        await waitForLocalCheckoutProcesses();
      },

      ...(opts.remoteHostId
        ? {
            async detach() {
              if (closed) return;
              resetClaudeGenerationTiming(runtimeState.generation);
              discardActiveContinuation('session_detached', true);
              clearUpstreamResponseIdle();
              discardDeferredResumeFailure();
              resetToolLoopGuards();
              continuationListeners.clear();
              clearPendingTools();
              turnInFlight = false;
              clearBridgeState();
              closed = true;
              try {
                dismissAllPending('session_closed', 'deny');
                inputQueue.end();
                abortController.abort();
                runningBackgroundTasks.clear();
                clearPendingBashContinuations();
                terminalBackgroundTaskIds.clear();
                closeAllAppliedHostMcpServers();
              } catch (e) {
                log.warn('detach threw', { error: String(e) });
              }
              if (activeRemoteQuery) {
                try {
                  await (activeRemoteQuery.detach ?? activeRemoteQuery.close)();
                } catch (e) {
                  log.warn('remoteQuery.detach threw (best-effort)', { error: String(e) });
                }
              }
            },
          }
        : {}),

      events(): AsyncIterable<AgentEvent> {
        return consumedEventStream();
      },

      getUsageSnapshot(): UsageSnapshot {
        return {
          ...usageTracker.snapshot(),
          ...(autoCompactController?.needsRollover() ? { needsRollover: true } : {}),
        };
      },

      async getContextUsage() {
        const getContextUsage = (q as {
          getContextUsage?: () => Promise<unknown>;
        }).getContextUsage;
        if (!getContextUsage) {
          throw new Error('Claude Code SDK does not support getContextUsage');
        }
        const usage = await getContextUsage.call(q) as import('../../types/context-usage.js').ContextUsageData;
        return normalizeClaudeContextUsage(usage);
      },

      async readMcpServerTools(serverName: string) {
        if (typeof q.mcpServerStatus !== 'function') return null;
        return claudeMcpServerToolsReport(await readSdkMcpStatus(q), serverName);
      },

      async callNativeToolCatalog(method: string, args: unknown[]) {
        if (opts.remoteHostId || hosted?.guest || reviewMode) throw new Error('UNSUPPORTED_CAPABILITY');
        const currentQ = q;
        const catalog = method === 'mcpServerStatus' && typeof currentQ.mcpServerStatus === 'function'
          ? { mcpServerStatus: () => readSdkMcpStatus(currentQ) }
          : currentQ;
        return callClaudeToolCatalog(catalog, method, args);
      },

      syncMcpServers: async (syncOpts?: { signal?: AbortSignal }) => {
        if (closed || hardReadOnly || reviewMode || opts.remoteHostId || hosted || opts[LOCAL_AGENT_CLIENT]) {
          return { status: 'unsupported' };
        }
        const currentQ = q as Query & {
          setMcpServers?: (servers: Record<string, McpServerConfig>) => Promise<{
            added?: string[];
            removed?: string[];
            errors?: Record<string, string>;
          }>;
          mcpServerStatus?: () => Promise<Array<{ name: string; status: string; scope?: string }>>;
        };
        if (typeof currentQ.setMcpServers !== 'function') {
          return { status: 'requires-recycle' };
        }
        const mounted = appliedHostMcp;
        const isCurrent = () => !closed && currentQ === q && mounted === appliedHostMcp
          && !rewindTransitionQueries.has(currentQ) && !canceledBridgeQueries.has(currentQ);
        if (mounted?.query !== currentQ || !isCurrent()) return { status: 'unchanged' };
        let nextDuplicateChoices = duplicateMcpChoices;
        if (!isolatedBotProfile(opts.botRuntimeProfile) && this.deps.resolveLocalMcpDuplicateChoices) {
          try {
            const resolved = await this.deps.resolveLocalMcpDuplicateChoices({ workingDir: opts.workingDir, env });
            if (resolved) {
              nextDuplicateChoices = {
                ...resolved,
                denyNativeServers: resolved.denyNativeServers.filter(
                  (name) => !mcpProviders.some((provider) => provider.name === name),
                ),
              };
            }
          } catch {
            log.warn('MCP duplicate preferences unavailable during hot-mount sync; preserving previous selection');
          }
        }
        if (syncOpts?.signal?.aborted || !isCurrent()) return { status: 'unchanged' };
        let skipNames: Set<string> | undefined;
        const requestedSkips = nextDuplicateChoices.skipHostServers;
        const nativeNames = nextDuplicateChoices.nativeServersToKeep;
        if (requestedSkips.length > 0 && nativeNames?.length && typeof currentQ.mcpServerStatus === 'function') {
          try {
            const statuses = await currentQ.mcpServerStatus();
            const allNativeReady = nativeNames.every((name) =>
              statuses.some((server) => server.name === name && server.status === 'connected' && server.scope === 'user'));
            if (allNativeReady) skipNames = new Set(requestedSkips);
          } catch {
            log.warn('MCP native status check unavailable during hot-mount sync; keeping host servers');
          }
        }
        if (syncOpts?.signal?.aborted || !isCurrent()) return { status: 'unchanged' };
        const previousEntries = mounted.entries;
        const nextEntries: ClaudeMcpEntries = new Map();
        populateClaudeMcpEntries(nextEntries, previousEntries, true, skipNames);
        const prevFingerprints = new Map(
          [...previousEntries.entries()].map(([name, entry]) => [name, entry.fingerprint]),
        );
        const nextFingerprints = new Map(
          [...nextEntries.entries()].map(([name, entry]) => [name, entry.fingerprint]),
        );
        const diff = diffMcpFingerprints(prevFingerprints, nextFingerprints);
        if (!diff.changed) {
          duplicateMcpChoices = nextDuplicateChoices;
          return { status: 'unchanged' };
        }
        const nextServers: Record<string, McpServerConfig> = Object.create(null);
        for (const [name, entry] of nextEntries) {
          nextServers[name] = entry.config;
        }
        let syncResult;
        try {
          syncResult = await currentQ.setMcpServers({ ...nextServers });
        } finally {
          if (!isCurrent()) closeUnusedMcpServers(nextEntries, previousEntries);
        }
        if (!isCurrent()) return { status: 'unchanged' };
        const errorEntries = syncResult?.errors && typeof syncResult.errors === 'object'
          ? Object.entries(syncResult.errors).filter(
              ([, message]) => typeof message === 'string' && message.length > 0,
            )
          : [];
        const failedNames = new Set(errorEntries.map(([name]) => name));
        if (failedNames.size > 0) {
          log.warn('Claude Code MCP hot-mount reported per-server errors; leaving failed servers unapplied for retry', {
            errors: Object.fromEntries(errorEntries),
          });
        }
        const appliedNextEntries = new Map(nextEntries);
        for (const failedName of failedNames) {
          const previous = previousEntries.get(failedName);
          if (previous) {
            appliedNextEntries.set(failedName, previous);
          } else {
            appliedNextEntries.delete(failedName);
          }
        }
        duplicateMcpChoices = nextDuplicateChoices;
        const previousHostNames = hostMcpServerNames;
        closeUnusedMcpServers(previousEntries, appliedNextEntries);
        mounted.entries = appliedNextEntries;
        hostMcpServerNames = new Set(appliedNextEntries.keys());
        if (!nextEntries.has('cindy_helper')) {
          reportedClaudeHelperState = undefined;
        } else if (failedNames.has('cindy_helper') && !previousHostNames.has('cindy_helper') && !syncOpts?.signal?.aborted) {
          reportClaudeExpectedHelperAvailability('failed', true);
        }
        const retainedNonHostNames = [...registeredMcpServerNames].filter((name) => !previousHostNames.has(name));
        registeredMcpServerNames = new Set([...retainedNonHostNames, ...hostMcpServerNames]);
        await refreshSdkMcpProvenance(currentQ, syncOpts?.signal);
        const effectiveAdded = diff.added.filter((name) => !failedNames.has(name));
        const effectiveRemoved = diff.removed.filter((name) => !failedNames.has(name));
        const effectiveUpdated = diff.updated.filter((name) => !failedNames.has(name));
        if (effectiveAdded.length === 0 && effectiveRemoved.length === 0 && effectiveUpdated.length === 0) {
          return { status: 'unchanged' };
        }
        return {
          status: 'synced',
          added: effectiveAdded,
          removed: effectiveRemoved,
          updated: effectiveUpdated,
        };
      },

      setInteractionResolver(resolver: InteractionResolver) {
        interactionResolver = resolver;
      },

      requiresModelSwitchRebuild: async (model, target) => {
        const provider = target?.providerId !== undefined ? target.providerId : mutableProviderId;
        const policy = target?.compactionPolicy !== undefined
          ? (target.compactionPolicy ?? undefined)
          : mutableCompactionPolicy;
        const window = target?.contextWindowBudget !== undefined
          ? (target.contextWindowBudget ?? resolveModelContextWindow(model, provider))
          : resolveModelContextWindow(model, provider);
        const expected: Record<string, string> = {};
        applyClaudeContextWindow(expected, window, getAutoCompactThresholdPct(model, provider, policy));
        const liveEnv = opts.remoteHostId ? remoteEnv : env;
        return expected.CLAUDE_CODE_AUTO_COMPACT_WINDOW !== liveEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW
          || expected.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE !== liveEnv?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
          || resolveMaxOutputTokens(model, provider) !== appliedMaxOutputTokens
          || await toolSearchNeedsRebuild(model, provider)
          || (await midConversationSystemFallbackFor(
            sdkModelFor(model), target?.providerId !== undefined ? target.providerId : midConversationSystemProviderId,
          )) !== appliedMidConversationSystemFallback;
      },

      async setModel(
        newModel: string,
        setModelOpts?: {
          providerId?: string | null;
          effort?: Effort;
          contextWindowBudget?: number | null;
          compactionPolicy?: ModelCompactionPolicy | null;
          [requireNativeModel]?: true;
        },
      ) {
        if (reviewMode) return;
        if (setModelOpts?.contextWindowBudget !== undefined) {
          mutableContextWindowBudget = setModelOpts.contextWindowBudget;
        }
        if (setModelOpts?.compactionPolicy !== undefined) {
          mutableCompactionPolicy = setModelOpts.compactionPolicy ?? undefined;
        }
        const targetProviderId = setModelOpts?.providerId !== undefined
          ? setModelOpts.providerId
          : mutableProviderId;
        if (await toolSearchNeedsRebuild(newModel, targetProviderId)) {
          const code = opts.remoteHostId ? 'REMOTE_MODEL_SWITCH_ROUTE_CHANGE' : 'CLAUDE_MODEL_SWITCH_REQUIRES_REBUILD';
          throw Object.assign(new Error(`[${code}] Tool Search changed; switching models requires a session rebuild`), { code });
        }
        if (opts.remoteHostId && resolveRemoteClaudeRoute) {
          const nextRoute = await resolveRemoteClaudeRoute({
            sessionId: opts.sessionId,
            providerId: targetProviderId,
            model: newModel,
          });
          const routeChanged =
            (nextRoute === null) !== (remoteRoute === null) ||
            (nextRoute !== null &&
              remoteRoute !== null &&
              (() => {
                const SUBSCRIPTION_TOKEN_KEY = 'CLAUDE_CODE_OAUTH_TOKEN';
                const PROVIDER_KEY_KEYS = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
                const SUBSCRIPTION_METADATA_KEYS = new Set([
                  'CLAUDE_CODE_OAUTH_TOKEN',
                  'CLAUDE_CODE_OAUTH_SCOPES',
                  'CLAUDE_CODE_SUBSCRIPTION_TYPE',
                  'CLAUDE_CODE_RATE_LIMIT_TIER',
                ]);
                const routeKeys = new Set([
                  ...Object.keys(remoteRoute.env),
                  ...Object.keys(nextRoute.env),
                ]);
                const nonSubscriptionPick = (env: Record<string, string>): Record<string, string> =>
                  Object.fromEntries(
                    [...routeKeys]
                      .filter((k) => !SUBSCRIPTION_METADATA_KEYS.has(k) && env[k] !== undefined)
                      .map((k) => [k, env[k]]),
                  );
                const spawnDeclares = new Set(Object.keys(remoteRoute.env));
                const subscriptionPresenceOf = (env: Record<string, string>): string[] =>
                  [...spawnDeclares]
                    .filter((k) => SUBSCRIPTION_METADATA_KEYS.has(k) && env[k] !== undefined)
                    .sort();
                return (
                  nextRoute.endpoint !== remoteRoute.endpoint ||
                  JSON.stringify(nonSubscriptionPick(nextRoute.env)) !==
                    JSON.stringify(nonSubscriptionPick(remoteEnv ?? {})) ||
                  JSON.stringify(subscriptionPresenceOf(nextRoute.env)) !==
                    JSON.stringify(subscriptionPresenceOf(remoteEnv ?? {}))
                );
              })()) ||
            (nextRoute === null &&
              remoteRoute === null &&
              (async () => {
                const currentAuthEnv = await getAuthEnv({ credentialMode: 'gateway-key' });
                return currentAuthEnv.ANTHROPIC_API_KEY !== remoteEnv?.ANTHROPIC_API_KEY;
              })());
          if (await routeChanged) {
            throw new Error(
              `[REMOTE_MODEL_SWITCH_ROUTE_CHANGE] switching to "${newModel}" requires a different remote route; close and recreate the remote session to apply it`,
            );
          }
        }
        const sdkModel = sdkModelFor(newModel);
        const outputLimitNeedsRebuild = resolveMaxOutputTokens(newModel, targetProviderId) !== appliedMaxOutputTokens;
        if (outputLimitNeedsRebuild && opts.remoteHostId) {
          throw new Error(
            `[REMOTE_MODEL_SWITCH_ROUTE_CHANGE] switching to "${newModel}" requires a different output limit; close and recreate the remote session to apply it`,
          );
        }
        const isControlBlocked = controlRequestsBlocked();
        const strict = setModelOpts?.[requireNativeModel] === true;
        if (strict && (closed || isControlBlocked)) throw new Error('Claude native model control is unavailable');
        const liveEnv = opts.remoteHostId ? remoteEnv : env;
        const exploreInheritCapNeedsRebuild = liveEnv
          ? exploreInheritCapEnvNeedsSync(liveEnv, sdkModel)
          : false;
        if (exploreInheritCapNeedsRebuild && opts.remoteHostId) {
          throw new Error(
            `[REMOTE_MODEL_SWITCH_ROUTE_CHANGE] switching to "${newModel}" would desync the remote Explore inherit-cap env; close and recreate the remote session to apply it`,
          );
        }
        log.debug('setModel', {
          from: mutableModel,
          to: newModel,
          sdk: sdkModel,
          controlRequestsBlocked: isControlBlocked,
          exploreInheritCapNeedsRebuild,
        });
        if (!isControlBlocked) {
          await q.applyFlagSettings({
            availableModels: currentAvailableSdkModels(newModel),
          });
          await q.setModel(sdkModel);
          if (!strict) {
            await applyRouteEffort(newModel, setModelOpts?.effort ?? mutableEffort, targetProviderId ?? null)
              .catch((e) => {
                log.warn('setModel: effort reapply for target model failed; model switch kept', {
                  model: newModel,
                  error: String(e),
                });
              });
          }
        }
        if (setModelOpts?.effort) mutableEffort = setModelOpts.effort;
        const usedNativeAutoReview = usesNativeClaudeAutoReview();
        mutableProviderId = targetProviderId ?? null;
        if (setModelOpts?.providerId !== undefined) midConversationSystemProviderId = setModelOpts.providerId;
        mutableAutoReviewCredentialMode = resolveEffectiveCredentialModeFromAuthSource(
          resolveAgentCredentialMode({
            agentKind: 'claude-code',
            providerId: mutableProviderId,
            model: newModel,
          }),
          authState.authSource,
        );
        mutableModel = newModel;
        autoReviewDecisionCache.clear();
        autoReviewUnavailableNotice.reset();
        autoReviewConfirmUndeliveredNotice.reset();
        if (
          !isControlBlocked
          && mutablePermissionMode === 'auto'
          && !planModeInEffect()
          && usedNativeAutoReview !== usesNativeClaudeAutoReview()
        ) {
          await requestSdkPermissionMode(q, toSdkPermissionMode('auto')).catch((e) => {
            log.warn('setModel: auto-review permission-mode reapply failed; model switch kept', {
              model: newModel,
              error: String(e),
            });
          });
        }
        const newContextWindow = resolveModelContextWindow(mutableModel);
        appliedContextWindow = newContextWindow;
        if (newContextWindow === undefined) {
          log.warn('setModel: target model contextWindow unknown in capabilities; tracker keeps previous window until next result', {
            model: newModel,
          });
        }
        usageTracker.setContextWindow(newContextWindow ?? 0);
        if (newContextWindow !== undefined) {
          autoCompactController?.onContextWindowChanged(newContextWindow);
          if (!isControlBlocked && !strict) {
            triggerAutoCompactIfNeeded();
          }
        }
        clearToolLoopObservations();
        if (exploreInheritCapNeedsRebuild && liveEnv && !opts.remoteHostId) {
          applyExploreInheritCapEnv(liveEnv, sdkModel, 'replace');
        }
        if ((exploreInheritCapNeedsRebuild || outputLimitNeedsRebuild) && !opts.remoteHostId) {
          modelEnvGeneration += 1;
        }
      },

      async setEffort(newEffort: Effort) {
        if (reviewMode) return;
        const sdkEffort = getSdkEffortForModel(mutableModel, newEffort, mutableProviderId);
        const isControlBlocked = controlRequestsBlocked();
        log.debug('setEffort', { from: mutableEffort, to: newEffort, sdk: sdkEffort, controlRequestsBlocked: isControlBlocked });
        if (!sdkEffort) {
          mutableEffort = newEffort;
          return;
        }
        if (!isControlBlocked) {
          const appliedEffort = await applyClaudeEffortFlagSettings(
            q,
            sdkEffort,
            getSdkMaxEffortFallbackForModel(mutableModel, mutableProviderId),
          );
          if (appliedEffort !== sdkEffort) {
            log.warn('setEffort: runtime rejected max; applied model-compatible fallback', {
              model: mutableModel,
              requested: sdkEffort,
              applied: appliedEffort,
            });
          }
        }
        mutableEffort = newEffort;
      },

      async setFastMode(enabled: boolean | 'ultrafast') {
        if (reviewMode && opts.fastModePolicy?.isAllowed() !== false) return;
        if (opts.fastModePolicy?.isAllowed() === false) enabled = false;
        if (enabled === 'ultrafast') throw new Error('Ultrafast requires the Codex runtime');
        const isControlBlocked = controlRequestsBlocked();
        log.debug('setFastMode', { from: mutableFastMode, to: enabled, controlRequestsBlocked: isControlBlocked });
        if (isControlBlocked && opts.fastModePolicy?.isAllowed() === false && mutableFastMode) {
          throw new Error('Subscription Fast policy is waiting for the native runtime to accept settings');
        }
        if (!isControlBlocked) {
          await q.applyFlagSettings({ fastMode: enabled });
        }
        mutableFastMode = enabled;
      },

      getEffort() {
        return mutableEffort;
      },

      getEffectiveEffort() {
        return mutableEffort ? clampEffortForClaude(mutableEffort) : null;
      },

      getFastMode() {
        return mutableFastMode;
      },

      async setPermissionMode(newMode) {
        if (hardReadOnly) {
          log.debug('setPermissionMode ignored for host-owned hard read-only session', {
            requested: newMode,
            reviewMode,
            readOnlyTools,
          });
          return;
        }
        while (planModeEntering()) await planModeEntry?.settled;
        if (newMode !== mutablePermissionMode) {
          autoReviewDecisionCache.clear();
          autoReviewUnavailableNotice.reset();
          autoReviewConfirmUndeliveredNotice.reset();
        }
        if (planModeInEffect()) {
          log.debug('setPermissionMode (deferred, plan mode active)', { from: mutablePermissionMode, to: newMode });
          mutablePermissionMode = newMode;
          return;
        }
        const planTurnNotEntered = planTurnActive;
        const moreOpen = newMode === 'bypassPermissions' && !planTurnNotEntered;
        const reason = `permission_mode_changed_to_${newMode}`;
        if (!moreOpen) dismissAllPending(reason, 'deny');
        const targetMode = () => planTurnActive ? 'default' : toSdkPermissionMode(newMode);
        const canUpdate = () => !closed && !controlRequestsBlocked() && !planModeInEffect();
        log.debug('setPermissionMode', { from: mutablePermissionMode, to: newMode, sdk: targetMode(), controlRequestsBlocked: controlRequestsBlocked() });
        while (canUpdate()) {
          const query = q;
          try {
            await requestSdkPermissionMode(query, targetMode());
          } catch (error) {
            await restoreSdkPermissionMode(query, () => q === query && canUpdate() && !planModeEntering());
            throw error;
          }
          if (confirmedSdkPermissionMode() === targetMode()) break;
        }
        mutablePermissionMode = newMode;
        if (moreOpen && canUpdate()) dismissAllPending(reason, 'allow');
      },

      async useCindyAutoReviewFallback() {
        if (nativeAutoReviewUnavailable) return;
        nativeAutoReviewUnavailable = true;
        autoReviewDecisionCache.clear();
        if (
          mutablePermissionMode === 'auto'
          && !planModeInEffect()
          && !controlRequestsBlocked()
        ) {
          await requestSdkPermissionMode(q, 'default');
        }
        log.warn('Claude native Auto reviewer unavailable; keeping Auto with Cindy fallback', {
          providerId: mutableProviderId,
          model: mutableModel,
        });
      },

      async setPlanMode(enabled: boolean) {
        if (reviewMode) return;
        if (mutablePlanMode === enabled) return;
        mutablePlanMode = enabled;
        planSelectionGeneration += 1;
        if (turnInFlight || planTurnActive) {
          log.debug('setPlanMode (deferred, turn in flight)', { enabled });
          return;
        }
        const moreOpen = !enabled && mutablePermissionMode === 'bypassPermissions';
        dismissAllPending(`plan_mode_${enabled ? 'enabled' : 'disabled'}`, moreOpen ? 'allow' : 'deny');
        const sdkMode = effectiveSdkPermissionMode();
        log.debug('setPlanMode', { enabled, sdk: sdkMode, underlying: mutablePermissionMode, controlRequestsBlocked: controlRequestsBlocked() });
        if (controlRequestsBlocked()) {
          return;
        }
        if (sdkMode === 'plan') {
          await enterSdkPlanMode();
          return;
        }
        await requestSdkPermissionMode(q, sdkMode);
      },

      getPlanMode() {
        return mutablePlanMode;
      },

      getExecutionPlanMode() {
        return planTurnActive || sdkPlanConfirmed()
          || sdkPermissionModes.get(q)?.mayBePlan === true;
      },

      async setExtraDirs(newDirs: string[], libraryRoot?: string | null, remote?: { hostId: string; directories: string[] }) {
        if (reviewMode) return;
        const remoteDirs = remote && remote.hostId === opts.remoteHostId && opts.remoteHostId
          ? remote.directories.filter(dir => newDirs.includes(dir)) : [];
        if (remoteExtraDirs.length !== remoteDirs.length || remoteExtraDirs.some((dir, i) => dir !== remoteDirs[i])) {
          remoteExtraDirs = [...remoteDirs];
          autoReviewDirectoryGeneration++;
        }
        mutableLibraryRoot = opts.remoteHostId ? undefined : (libraryRoot ?? (mutableLibraryRoot === undefined ? undefined : null));
        if (
          mutableExtraDirs.length === newDirs.length
          && mutableExtraDirs.every((dir, index) => dir === newDirs[index])
        ) return;
        log.debug('setExtraDirs', { from: mutableExtraDirs.length, to: newDirs.length });
        mutableExtraDirs = [...newDirs];
        autoReviewDirectoryGeneration++;
        extraDirsRebuildAttempted = false;
      },

      async setWritableDirs(newDirs: string[], remote?: { hostId: string; directories: string[] }) {
        if (reviewMode) return;
        const remoteDirs = remote && remote.hostId === opts.remoteHostId && opts.remoteHostId
          ? remote.directories.filter(dir => newDirs.includes(dir)) : [];
        if (remoteWritableDirs.length !== remoteDirs.length || remoteWritableDirs.some((dir, i) => dir !== remoteDirs[i])) {
          if (remoteWritableDirs.some(dir => !remoteDirs.includes(dir)))
            dismissDirectorySensitivePending('writable_dirs_revoked');
          remoteWritableDirs = [...remoteDirs];
          autoReviewDirectoryGeneration++;
        }
        if (
          mutableWritableDirs.length === newDirs.length
          && mutableWritableDirs.every((dir, index) => dir === newDirs[index])
        ) return;
        const revoked = mutableWritableDirs.some((dir) => !newDirs.includes(dir));
        log.debug('setWritableDirs', { from: mutableWritableDirs.length, to: newDirs.length, revoked });
        mutableWritableDirs = [...newDirs];
        autoReviewDirectoryGeneration++;
        if (revoked) dismissDirectorySensitivePending('writable_dirs_revoked');
      },

      async setVendorOptions(patch: Record<string, unknown>) {
        const before = JSON.stringify(vo);
        Object.assign(vo, patch);
        log.debug('setVendorOptions', { patch: Object.keys(patch), changed: JSON.stringify(vo) !== before });
      },

      isPreparingUserTurn: bridgeStateActive,

      hasPendingHostOperation(): boolean {
        return rewindOperationsInFlight > 0 || controlRequestsBlocked() || cancellationRebuildGate !== null ||
          activeBridgeRewindResumeAt !== undefined;
      },

      isTurnRunning(): boolean {
        return isAnyProductTurnActive();
      },

      async previewRewindFiles(userUuid: string): Promise<RewindFilesResult> {
        rewindOperationsInFlight++;
        try {
          while (idleResumeRebuildGate) {
            await idleResumeRebuildGate;
          }
          if (continuationCancellationRequiresQueryRebuild) {
            await rebuildCancelledContinuationQuery(undefined, { queueCompactBridge: false });
          }
          log.info('previewRewindFiles', { userUuid, sdkSessionId });
          try {
            const result = await q.rewindFiles(userUuid, { dryRun: true });
            log.info('previewRewindFiles result', {
              canRewind: result.canRewind,
              filesCount: result.filesChanged?.length ?? 0,
              insertions: result.insertions,
              deletions: result.deletions,
              error: result.error ?? null,
            });
            return result;
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            log.warn('previewRewindFiles SDK threw', { error: errMsg });
            return {
              canRewind: false,
              error: errMsg,
              filesChanged: [],
              insertions: 0,
              deletions: 0,
            };
          }
        } finally {
          rewindOperationsInFlight--;
        }
      },

      finalDispatchGuard: !hosted && !opts.remoteHostId,
      async commitRewindFiles(
        userUuid: string,
        priorAssistantUuid: string,
        rewindOpts?: RewindCommitOptions,
        beforeDispatch?: () => void,
      ): Promise<undefined> {
        rewindOperationsInFlight++;
        try {
          while (idleResumeRebuildGate) {
            await idleResumeRebuildGate;
          }
          if (continuationCancellationRequiresQueryRebuild) {
            await rebuildCancelledContinuationQuery(undefined, { queueCompactBridge: false });
          }
          log.info('commitRewindFiles ▶', { userUuid, priorAssistantUuid, sdkSessionId });
          const restoreFiles = userUuid && (!beforeDispatch || (await q.rewindFiles(userUuid, { dryRun: true })).canRewind);
          beforeDispatch?.();
          if (restoreFiles) try {
            const result = await q.rewindFiles(userUuid, { dryRun: false });
            if (beforeDispatch && !result.canRewind) throw new Error(result.error ?? 'File restore failed');
            log.debug('commitRewindFiles: SDK rewindFiles ok');
          } catch (err) {
            if (beforeDispatch) throw err;
            if (rewindOpts?.rewindsToNativeThreadStart) {
              log.warn('commitRewindFiles: rewindFiles failed on files-only rewind', {
                error: err instanceof Error ? err.message : String(err),
              });
              throw err;
            }
            log.warn('commitRewindFiles: rewindFiles failed, continuing (forkSession on next send will retry)', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
          if (rewindOpts?.rewindsToNativeThreadStart) {
            log.info('commitRewindFiles ◀ files only; host restarts the native session');
            return undefined;
          }
          pendingRewindTo = priorAssistantUuid;
          rewindTransitionQueries.add(q);
          try {
            q.close();
            log.debug('commitRewindFiles: q.close() ok');
          } catch (err) {
            log.warn('commitRewindFiles: q.close() threw', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
          turnInFlight = false;
          runningBackgroundTasks.clear();
          clearPendingBashContinuations();
          terminalBackgroundTaskIds.clear();
          clearBridgeState();
          log.info('commitRewindFiles ◀ pendingRewindTo set, awaiting next send to rebuild');
          return undefined;
        } finally {
          rewindOperationsInFlight--;
        }
      },
    };

    if (requireNativeResume) {
      try {
        await q.initializationResult();
        if (closed || sdkSessionId !== opts.resumeSessionId) {
          throw new Error('Native history resume did not restore the transferred session');
        }
      } catch (error) {
        await handle.close();
        throw error;
      }
    }
    const rewindPoint = vo._cindyNativeRewindPoint as { sdkSessionId: string; uuid: string } | undefined;
    if (rewindPoint && rewindPoint.sdkSessionId === opts.resumeSessionId) {
      await handle.commitRewindFiles!('', rewindPoint.uuid);
    }
    return handle;
  }

  async getMemoryStatus(): Promise<MemoryStatus> {
    const stats = await this.collectClaudeMemoryStats().catch((e) => {
      this.deps.logger.warn('getMemoryStatus: stats fs scan failed', { error: String(e) });
      return undefined;
    });
    return {
      enabled: this.memoryOverride ?? true,
      source: this.memoryOverride === undefined ? 'agent-default' : 'host-runtime',
      ...(stats ? { stats } : {}),
    };
  }

  async setMemory(enabled: boolean): Promise<MemorySetResult> {
    this.deps.logger.info('claude-code: setMemory', { from: this.memoryOverride, to: enabled });
    this.memoryOverride = enabled;
    return { effective: 'next-session' };
  }

  async resetMemory(assertCurrent?: () => void): Promise<MemoryResetResult> {
    const log = this.deps.logger.child('claude-code/resetMemory');
    const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
    const claudeRoot = path.join(os.homedir(), '.claude') + path.sep;
    if (!projectsRoot.startsWith(claudeRoot) || projectsRoot === claudeRoot.slice(0, -1)) {
      throw new Error(`refuse to reset: unsafe projects root "${projectsRoot}"`);
    }

    let removedEntries = 0;
    let removedBytes = 0;
    const projects = await fs.readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
    log.info('resetMemory ▶', { projectsRoot, projectCount: projects.length });

    for (const proj of projects) {
      if (!proj.isDirectory()) continue;
      const memoryDir = path.join(projectsRoot, proj.name, 'memory');
      const stat = await fs.stat(memoryDir).catch(() => null);
      if (!stat?.isDirectory()) continue;

      const dirStat = await statMemoryDir(memoryDir).catch(() => ({ entryCount: 0, sizeBytes: 0 }));
      assertCurrent?.();
      try {
        await fs.rm(memoryDir, { recursive: true, force: true });
        removedEntries += dirStat.entryCount;
        removedBytes += dirStat.sizeBytes;
      } catch (e) {
        log.warn('failed to remove memory dir, skipping', {
          memoryDir,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    log.info('resetMemory ◀', { removedEntries, removedBytes });
    return { removedEntries, removedBytes };
  }

  private async collectClaudeMemoryStats() {
    const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
    let entryCount = 0;
    let sizeBytes = 0;
    const projects = await fs.readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
    for (const proj of projects) {
      if (!proj.isDirectory()) continue;
      const memoryDir = path.join(projectsRoot, proj.name, 'memory');
      const sub = await statMemoryDir(memoryDir).catch(() => null);
      if (!sub) continue;
      entryCount += sub.entryCount;
      sizeBytes += sub.sizeBytes;
    }
    return {
      entryCount,
      sizeBytes,
      storagePath: projectsRoot,
    };
  }

  async forkSdkSession(opts: ForkSdkSessionOptions): Promise<ForkSdkSessionResult> {
    const account = opts.providerId === 'anthropic' ? opts[NATIVE_SUBSCRIPTION_ACCOUNT] : undefined;
    account?.assertCurrent();
    const projectsRoot = account ? path.join(account.configDir, 'projects') : undefined;
    const sessionStore = projectsRoot ? await claudeProfileSessionStore(projectsRoot, opts.sourceSdkSessionId, opts.workingDir) : undefined;
    const log = this.deps.logger.child('claude-code/fork');
    const logRepairResult = (
      phase: 'source-preflight' | 'source-retry' | 'forked-post',
      sessionId: string,
      result: RepairForkedClaudeJsonlResult,
    ) => {
      if (result.compactMetadataRepairs.length === 0) return;
      log.warn('forkSdkSession Claude JSONL repair', {
        phase,
        sessionId,
        filePath: result.filePath,
        backupPath: result.backupPath ?? '<none>',
        compactBoundaryCount: result.compactBoundaryCount,
        remappedCompactRefCount: result.remappedCompactRefCount,
        unresolvedCompactRefCount: result.unresolvedCompactRefCount,
        clearedInvalidPreservedSegmentRefCount: result.clearedInvalidPreservedSegmentRefCount,
        compactMetadataRepairs: result.compactMetadataRepairs.map((repair) => ({
          boundaryUuid: repair.boundaryUuid ?? '<missing>',
          invalidRefs: repair.invalidRefs,
          removedPreservedSegment: repair.removedPreservedSegment,
          removedPreservedMessages: repair.removedPreservedMessages,
        })),
      });
    };
    const forkOnce = async () => {
      const { workingDir, sourceSdkSessionId } = opts;
      const forkOptions = {
        upToMessageId: opts.upToMessageId,
        title: opts.title,
      };
      if (sessionStore) return sdkForkSession(sourceSdkSessionId, { ...forkOptions, sessionStore, dir: workingDir });
      if (workingDir) {
        try {
          return await sdkForkSession(sourceSdkSessionId, { ...forkOptions, dir: workingDir });
        } catch (error) {
          if (!(error instanceof Error) || error.message !== `Session ${sourceSdkSessionId} not found in project directory for ${workingDir}`) {
            throw error;
          }
        }
      }
      return sdkForkSession(sourceSdkSessionId, forkOptions);
    };
    log.info('forkSdkSession ▶', {
      sourceSdkSessionId: opts.sourceSdkSessionId,
      upToMessageId: opts.upToMessageId,
      title: opts.title,
      workingDir: opts.workingDir ?? '<none>',
    });
    const sourceRepairResult = await repairForkedClaudeSessionJsonl({
      projectsRoot,
      sessionId: opts.sourceSdkSessionId,
      workingDir: opts.workingDir,
    });
    logRepairResult('source-preflight', opts.sourceSdkSessionId, sourceRepairResult);
    if (sourceRepairResult.invalidPreservedSegmentRefCount > 0) {
      throw new Error(
        `source Claude JSONL has ${sourceRepairResult.invalidPreservedSegmentRefCount} invalid compact preservedSegment reference(s) before fork`,
      );
    }
    let newSdkSessionId: string;
    try {
      ({ sessionId: newSdkSessionId } = await forkOnce());
    } catch (error) {
      if (!isInvalidCompactPreservedSegmentForkError(error)) throw error;
      log.warn('forkSdkSession Claude SDK fork failed; repairing source JSONL and retrying once', {
        sourceSdkSessionId: opts.sourceSdkSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      const retryRepairResult = await repairForkedClaudeSessionJsonl({
        projectsRoot,
        sessionId: opts.sourceSdkSessionId,
        workingDir: opts.workingDir,
      });
      logRepairResult('source-retry', opts.sourceSdkSessionId, retryRepairResult);
      if (retryRepairResult.invalidPreservedSegmentRefCount > 0) {
        throw new Error(
          `source Claude JSONL has ${retryRepairResult.invalidPreservedSegmentRefCount} invalid compact preservedSegment reference(s) after retry repair`,
        );
      }
      try {
        ({ sessionId: newSdkSessionId } = await forkOnce());
        log.info('forkSdkSession Claude SDK fork retry succeeded', {
          sourceSdkSessionId: opts.sourceSdkSessionId,
          newSdkSessionId,
        });
      } catch (retryError) {
        log.warn('forkSdkSession Claude SDK fork retry failed', {
          sourceSdkSessionId: opts.sourceSdkSessionId,
          error: retryError instanceof Error ? retryError.message : String(retryError),
        });
        throw retryError;
      }
    }
    const repairResult = await repairForkedClaudeSessionJsonl({
      projectsRoot,
      sessionId: newSdkSessionId,
      workingDir: opts.workingDir,
    });
    logRepairResult('forked-post', newSdkSessionId, repairResult);
    if (repairResult.invalidPreservedSegmentRefCount > 0) {
      throw new Error(
        `forked Claude JSONL has ${repairResult.invalidPreservedSegmentRefCount} invalid compact preservedSegment reference(s) after uuid remap`,
      );
    }

    if (opts.workingDir) {
      try {
        const outcome = await ensureClaudeTranscriptInWorkingDir({
          sdkSessionId: newSdkSessionId,
          projectsRoot,
          workingDir: opts.workingDir,
        });
        if (outcome === 'restored') {
          log.info('forkSdkSession transcript relocation', {
            newSdkSessionId,
            workingDir: opts.workingDir,
            outcome,
          });
        } else if (outcome === 'missing' || outcome === 'target-key-inexact') {
          log.warn('forkSdkSession transcript relocation incomplete (resume-side bootstrap will retry)', {
            newSdkSessionId,
            workingDir: opts.workingDir,
            outcome,
          });
        }
      } catch (e) {
        log.warn('forkSdkSession transcript relocation failed (resume-side bootstrap will retry)', {
          newSdkSessionId,
          workingDir: opts.workingDir,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    log.info('forkSdkSession ◀', {
      newSdkSessionId,
      uuidMapSize: repairResult.uuidMap.size,
      jsonlLineCount: repairResult.lineCount,
      initialContextTokens: repairResult.initialContextTokens,
      compactBoundaryCount: repairResult.compactBoundaryCount,
      remappedCompactRefCount: repairResult.remappedCompactRefCount,
      unresolvedCompactRefCount: repairResult.unresolvedCompactRefCount,
    });
    return {
      newSdkSessionId,
      uuidMap: repairResult.uuidMap,
      ...(repairResult.initialContextTokens > 0
        ? { initialContextTokens: repairResult.initialContextTokens }
        : {}),
    };
  }
}

async function statMemoryDir(dir: string): Promise<{ entryCount: number; sizeBytes: number }> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  let entryCount = 0;
  let sizeBytes = 0;
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (!ent.name.endsWith('.md')) continue;
    entryCount += 1;
    const stat = await fs.stat(path.join(dir, ent.name)).catch(() => null);
    if (stat) sizeBytes += stat.size;
  }
  return { entryCount, sizeBytes };
}
