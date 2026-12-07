/**
 * Executable Engine × Session Type capability matrix for context-budget changes.
 *
 * Codifies the PR #15965 lesson: before removing any eager context push (history,
 * metadata, prompt blocks), verify whether every affected Engine × Session Type
 * actually has a pull path (`cindy_helper`) or requires a compact fallback, and
 * whether changing its tool surface risks Prompt Cache invalidation.
 */

import type { ContextFootprintEngine } from './context-footprint.js';

export const CONTEXT_CAPABILITY_ENGINES: readonly ContextFootprintEngine[] = [
  'claude-code',
  'codex',
  'pi',
  'acp',
];

export type ContextSessionType =
  | 'ordinary'
  | 'orca-lead'
  | 'orca-worker'
  | 'bot-isolated'
  | 'review'
  | 'remote-ssh'
  | 'hosted-guest'
  | 'host-headless'
  | 'local-app';

export const CONTEXT_SESSION_TYPES: readonly ContextSessionType[] = [
  'ordinary',
  'orca-lead',
  'orca-worker',
  'bot-isolated',
  'review',
  'remote-ssh',
  'hosted-guest',
  'host-headless',
  'local-app',
];

export type CapabilityAvailability = 'yes' | 'no' | 'conditional';

export type ToolLoadingMode =
  | 'deferred-supported'
  | 'inline-all'
  | 'gateway-2tool'
  | 'catalog-or-native';

export interface ContextCapabilityRow {
  readonly engine: ContextFootprintEngine;
  readonly sessionType: ContextSessionType;
  /** Whether the session can call `cindy_helper` (e.g. `get_task_digest` / `get_chat_history`). */
  readonly hasCindyHelper: CapabilityAvailability;
  /** How MCP tool schemas reach the model on this engine. */
  readonly toolLoadingMode: ToolLoadingMode;
  /** Whether the Cindy host injects `<ghost-roster>` into system / developer / briefing prompt. */
  readonly systemPromptInjectsGhostRoster: boolean;
  /** Whether `orca_worker_bridge` should be exposed to this session. */
  readonly mountsOrcaWorkerBridge: boolean;
  readonly notes: string;
}

const TOOL_LOADING_BY_ENGINE: Readonly<Record<ContextFootprintEngine, ToolLoadingMode>> = {
  'claude-code': 'deferred-supported',
  codex: 'inline-all',
  pi: 'gateway-2tool',
  acp: 'catalog-or-native',
};

function hasHelperFor(
  engine: ContextFootprintEngine,
  sessionType: ContextSessionType,
): CapabilityAvailability {
  if (sessionType === 'review' || sessionType === 'remote-ssh' || sessionType === 'local-app') {
    return 'no';
  }
  if (engine === 'acp') {
    // ACP depends on the external plugin engine accepting HTTP MCP servers at session/new.
    return 'conditional';
  }
  if (sessionType === 'bot-isolated') {
    // Isolated bot profiles may freeze-allow or omit cindy_helper via botMcpPolicy.
    return 'conditional';
  }
  return 'yes';
}

function injectsSystemGhostRosterFor(
  sessionType: ContextSessionType,
): boolean {
  return (
    sessionType === 'ordinary'
    || sessionType === 'orca-lead'
    || sessionType === 'orca-worker'
    || sessionType === 'hosted-guest'
    || sessionType === 'host-headless'
  );
}

function notesFor(
  engine: ContextFootprintEngine,
  sessionType: ContextSessionType,
): string {
  if (sessionType === 'review') {
    return 'Hard read-only review task: no cindy_helper, no private ghost roster; needs compact fallback when eager push is removed.';
  }
  if (sessionType === 'remote-ssh') {
    return 'Ordinary SSH session only receives remote allowlist MCPs (collab/memory/bot-helper); no local cindy_helper or local ghost roster.';
  }
  if (sessionType === 'local-app') {
    return 'Local agent client app session uses client-supplied MCP only; no cindy_helper.';
  }
  if (sessionType === 'orca-worker') {
    return 'Only session type that mounts orca_worker_bridge; lock tool surface at startup to preserve prompt cache.';
  }
  if (sessionType === 'orca-lead') {
    return 'Uses cindy_orca for team control; must not mount orca_worker_bridge.';
  }
  if (sessionType === 'bot-isolated') {
    return 'Frozen bot profile omits full plugin roster; MCP availability is governed by botMcpPolicy.';
  }
  if (sessionType === 'hosted-guest') {
    return 'Uses controller tunnel MCPs and controller ghost roster snapshot, never host-local plugins.';
  }
  if (sessionType === 'host-headless') {
    return 'Headless Node Host wires getGhostRosterPrompt and local-only get_chat_history (no remote digest).';
  }
  if (engine === 'codex') {
    return 'Codex inlines all enabled MCP schemas into every turn; keep unused session-scoped servers disabled per thread.';
  }
  if (engine === 'acp') {
    return 'Check hasAcceptedMcpServer("cindy_helper") at runtime; ACP engines without HTTP MCP need compact fallbacks.';
  }
  if (engine === 'claude-code') {
    return 'ToolSearch defers MCP tools on XD/Anthropic; compatible providers without tool_reference still inline enabled schemas.';
  }
  return 'Pi exposes MCP tools through its 2-tool gateway; still filter unused servers per session to avoid startup roundtrips.';
}

export const CONTEXT_CAPABILITY_MATRIX: readonly ContextCapabilityRow[] =
  CONTEXT_CAPABILITY_ENGINES.flatMap((engine) =>
    CONTEXT_SESSION_TYPES.map((sessionType): ContextCapabilityRow => ({
      engine,
      sessionType,
      hasCindyHelper: hasHelperFor(engine, sessionType),
      toolLoadingMode: TOOL_LOADING_BY_ENGINE[engine],
      systemPromptInjectsGhostRoster: injectsSystemGhostRosterFor(sessionType),
      mountsOrcaWorkerBridge: sessionType === 'orca-worker',
      notes: notesFor(engine, sessionType),
    })),
  );

export function lookupContextCapability(
  engine: ContextFootprintEngine,
  sessionType: ContextSessionType,
): ContextCapabilityRow {
  const row = CONTEXT_CAPABILITY_MATRIX.find(
    (entry) => entry.engine === engine && entry.sessionType === sessionType,
  );
  if (!row) {
    throw new Error(`Missing capability matrix row for ${engine} / ${sessionType}`);
  }
  return row;
}
