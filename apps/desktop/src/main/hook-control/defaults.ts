import type { Effort, EngineKind } from '@cindy/maker-core';

export interface HookDefaultsDeps {
  readDefaults: () => {
    agentKind: 'claude-code' | 'codex' | 'pi';
    agents: Record<
      'claude-code' | 'codex' | 'pi',
      { providerId: string | null; model: string; effort: string }
    >;
  };
  getModels: (agentKind: 'claude-code' | 'codex' | 'pi') => Array<{
    id: string;
    efforts: readonly string[];
    defaultEffort: string | null;
  }>;
  getPermissionModes: (agentKind: 'claude-code' | 'codex' | 'pi') => readonly string[];
  log: { warn(msg: string): void };
}

export interface ResolvedHookSessionConfig {
  agentDeviceId?: string | null;
  agentKind: EngineKind;
  model: string;
  effort: Effort | '' | undefined;
  permissionMode: string;
  providerId: string | null;
}

export type ResolvedBuiltinHookSessionConfig = Omit<ResolvedHookSessionConfig, 'agentKind' | 'effort'> & {
  agentKind: 'claude-code' | 'codex' | 'pi';
  effort: Effort | undefined;
};

const AGENT_KINDS = new Set(['claude-code', 'codex', 'pi']);

export function resolveHookSessionConfig(
  deps: HookDefaultsDeps,
  overrides: {
    agentKind: string | null;
    model: string | null;
    effort: string | null;
    permissionMode: string | null;
  },
): ResolvedBuiltinHookSessionConfig {
  const defaults = deps.readDefaults();

  const agentKind: 'claude-code' | 'codex' | 'pi' =
    overrides.agentKind !== null && AGENT_KINDS.has(overrides.agentKind)
      ? (overrides.agentKind as 'claude-code' | 'codex' | 'pi')
      : defaults.agentKind;

  const models = deps.getModels(agentKind);
  const findModel = (id: string) => models.find((m) => m.id === id);

  let model: string;
  if (overrides.model !== null && findModel(overrides.model)) {
    model = overrides.model;
  } else {
    if (overrides.model !== null) {
      deps.log.warn(
        `hook override model '${overrides.model}' not available for ${agentKind}, falling back to desktop default`,
      );
    }
    const draft = defaults.agents[agentKind]?.model;
    if (draft && findModel(draft)) {
      model = draft;
    } else {
      model = models[0]?.id ?? draft ?? '';
    }
  }

  const descriptor = findModel(model);
  let effort: string | undefined;
  if (descriptor === undefined || descriptor.efforts.length === 0) {
    effort = undefined;
  } else if (overrides.effort !== null && descriptor.efforts.includes(overrides.effort)) {
    effort = overrides.effort;
  } else {
    if (overrides.effort !== null) {
      deps.log.warn(
        `hook override effort '${overrides.effort}' not supported by ${model}, falling back`,
      );
    }
    const draftEffort = defaults.agents[agentKind]?.effort;
    if (draftEffort && descriptor.efforts.includes(draftEffort)) {
      effort = draftEffort;
    } else {
      effort = descriptor.defaultEffort ?? descriptor.efforts[0];
    }
  }

  const draftProviderId = defaults.agents[agentKind]?.providerId;
  const providerId = draftProviderId?.trim() ? draftProviderId.trim() : null;

  let permissionMode = 'bypassPermissions';
  if (overrides.permissionMode !== null) {
    const supported = deps.getPermissionModes(agentKind);
    if (supported.includes(overrides.permissionMode)) {
      permissionMode = overrides.permissionMode;
    } else if (supported.length > 0) {
      permissionMode = supported[0];
      deps.log.warn(
        `hook override permissionMode '${overrides.permissionMode}' not supported by ${agentKind}, falling back to strictest supported '${permissionMode}'`,
      );
    } else {
      deps.log.warn(
        `hook override permissionMode '${overrides.permissionMode}' rejected: ${agentKind} declares no permission modes; using legacy default 'bypassPermissions'`,
      );
    }
  }

  return { agentKind, model, effort: effort as Effort | undefined, permissionMode, providerId };
}
