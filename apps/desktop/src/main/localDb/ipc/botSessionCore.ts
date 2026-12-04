/** Shared route and row shape for a teammate-owned task. The two launchers bind
 * their own database and runtime ports around this one business projection. */
import { NEW_BOT_DEFAULT_PI_MODEL, NEW_BOT_DEFAULT_PI_PROVIDER } from '../../../shared/botDefaults.js';
import type { BotModelRoute } from '../../../shared/botModelChain.js';
import type { OpenedSessionRow } from '../sessionOpening.js';

export function botSessionPayload(row: OpenedSessionRow) {
  return {
    id: row.id,
    title: row.title,
    workingDir: row.workingDir ?? null,
    ...(row.projectDir ? { projectDir: row.projectDir } : {}),
    workspaceKind: row.workspaceKind,
    model: row.model,
    effort: row.effort,
    fastMode: row.fastMode,
    permissionMode: row.permissionMode,
    agentKind: row.agentKind,
    remoteHostId: row.remoteHostId ?? null,
    providerId: row.providerId ?? null,
    agentDeviceId: row.agentDeviceId ?? null,
    extraDirs: row.extraDirs,
    source: row.source,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function botSessionAgentKind(config: { harness?: unknown }): 'cc' | 'codex' | 'pi' | 'acp' {
  return config.harness === 'codex' || config.harness === 'pi' || config.harness === 'acp' ? config.harness : 'cc';
}

function defaultBotModelForConfig(config: Record<string, unknown>): string {
  const kind = botSessionAgentKind(config);
  return kind === 'pi' ? NEW_BOT_DEFAULT_PI_MODEL : kind === 'acp' ? 'default' : 'claude-sonnet-4-6';
}

export function botSessionPermissionMode(config: Record<string, unknown>): 'ask' | 'auto' | 'bypassPermissions' {
  return config.permissions === 'trusted' ? 'bypassPermissions' : config.permissions === 'auto' ? 'auto' : 'ask';
}

/** Session runtime fields every Bot-owned Chat (canonical or group lane) starts from. */
export function botSessionRouteFields(config: Record<string, unknown>, primaryRoute: BotModelRoute | null) {
  const agentKind = botSessionAgentKind(primaryRoute ?? config);
  return {
    model:
      primaryRoute?.model ??
      (typeof config.model === 'string' && config.model.trim()
        ? config.model.trim()
        : defaultBotModelForConfig(config)),
    providerId:
      primaryRoute?.providerId ??
      (typeof config.providerId === 'string' && config.providerId.trim()
        ? config.providerId.trim()
        : config.providerId === null
          ? null
          : agentKind === 'pi'
            ? NEW_BOT_DEFAULT_PI_PROVIDER
            : undefined),
    // Local admission chooses the model default. Remote tasks skip it and persist '' for no selection.
    effort: primaryRoute?.effort || (primaryRoute?.agentDeviceId ? '' : undefined),
    fastMode: agentKind === 'acp' ? false : (primaryRoute?.fastMode ?? config.fastMode === true),
    agentDeviceId: primaryRoute?.agentDeviceId ?? null,
    agentKind,
    permissionMode: botSessionPermissionMode(config),
  };
}
