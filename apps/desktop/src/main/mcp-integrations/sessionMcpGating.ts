/**
 * Per-session MCP visibility helpers shared by Codex, Pi, Desktop, and Host.
 *
 * Shared bridges (Codex app-server / Pi HTTP bridge) pre-register session-scoped
 * providers with an empty `workingDir` / empty `vendorOptions` so later threads
 * can activate them without restarting unrelated running sessions. Each concrete
 * session still narrows visibility back down here at thread/session start so
 * unrelated tasks do not pay schema tokens or startup roundtrips for tools they
 * cannot use.
 */
import type { McpProvider } from '@cindy/maker-core';

export const ORCA_WORKER_BRIDGE_MCP_SERVER_NAME = 'orca_worker_bridge';
export const SLACK_MCP_SERVER_NAME = 'cindy_slack';

/**
 * Engines whose Cindy host injects `<ghost-roster>` into the system / developer /
 * briefing prompt via `getGhostRosterPrompt`. For these engines, repeating the
 * same JSONL roster inside `ghost_list`'s tool description wastes prompt context
 * without adding recall signal; external / non-host-prompted callers keep the
 * tool-description roster fallback.
 */
export const SYSTEM_PROMPT_GHOST_ROSTER_AGENT_KINDS: ReadonlySet<string> = new Set([
  'claude-code',
  'codex',
  'pi',
  'acp',
]);

export function engineInjectsSystemGhostRoster(agentKind?: string): boolean {
  return typeof agentKind === 'string' && SYSTEM_PROMPT_GHOST_ROSTER_AGENT_KINDS.has(agentKind);
}

export function isOrcaWorkerVendorOptions(vendorOptions?: Record<string, unknown>): boolean {
  return vendorOptions?.orcaRole === 'worker' || vendorOptions?.orcaRemoteWorker === true;
}

/**
 * Evaluate live `cindy_slack` availability for a concrete Codex or Pi session.
 * Passing a non-empty `workingDir` bypasses the shared-bridge pre-registration
 * exception in `createLiziMcpProviders` so binding state, server tool capability,
 * and builtin plugin policy are checked per session without restarting the bridge.
 */
export function isSlackSessionEnabled(
  providers: readonly McpProvider[],
  agentKind: 'codex' | 'pi',
  session?: { workingDir?: string; vendorOptions?: Record<string, unknown> },
): boolean {
  const provider = providers.find((item) => item.name === SLACK_MCP_SERVER_NAME);
  if (!provider?.isEnabled) return true;
  const workingDir =
    typeof session?.workingDir === 'string' && session.workingDir.trim().length > 0
      ? session.workingDir
      : '__session__';
  return provider.isEnabled({
    agentKind,
    workingDir,
    ...(session?.vendorOptions ? { vendorOptions: session.vendorOptions } : {}),
  });
}
