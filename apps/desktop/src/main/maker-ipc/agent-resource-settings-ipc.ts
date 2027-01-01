import {
  MAX_CONCURRENT_COMMANDS_CAP,
  MAX_DELEGATION_DEPTH_CAP,
  type AgentResourceSettings,
} from '../maker-host/agent-resource-settings-store.js';
import type { OverrideSettingsState } from '../maker-host/override-settings-file.js';
import { createLogger, maskPath } from '../logger.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { workdirDiagnosticErrorCode } from '../workdirDiagnostics.js';

const log = createLogger('maker-ipc:agent-resource-settings');
const AGENT_RESOURCE_SETTING_KEYS = [
  'maxConcurrentCommands',
  'processPriority',
  'capToolchainThreads',
  'maxDelegationDepth',
  'saveWhenPowerIsShort',
] as const;
export type AgentResourceSettingKey = (typeof AGENT_RESOURCE_SETTING_KEYS)[number];
const AGENT_RESOURCE_PRIORITIES = ['normal', 'low', 'lowest'] as const;

export interface AgentResourceSettingsIpcDeps {
  assertTrustedSender: (event: unknown) => void;
  readState: () => OverrideSettingsState<AgentResourceSettings>;
  write: (
    key: keyof AgentResourceSettings,
    value: AgentResourceSettings[keyof AgentResourceSettings],
  ) => void;
  reset: () => AgentResourceSettings;
}

function isAgentResourceSettingKey(key: unknown): key is AgentResourceSettingKey {
  return typeof key === 'string'
    && (AGENT_RESOURCE_SETTING_KEYS as readonly string[]).includes(key);
}

function validateAgentResourceSettingValue(
  key: AgentResourceSettingKey,
  value: unknown,
): AgentResourceSettings[AgentResourceSettingKey] {
  if (key === 'maxConcurrentCommands') {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
      throwIpcError('INVALID_PARAMS', `${key} must be an integer`);
    }
    if (value < 0) throwIpcError('INVALID_PARAMS', `${key} must be >= 0`);
    if (value > MAX_CONCURRENT_COMMANDS_CAP) {
      throwIpcError('INVALID_PARAMS', `${key} must be <= ${MAX_CONCURRENT_COMMANDS_CAP}`);
    }
    return value;
  }
  if (key === 'maxDelegationDepth') {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
      throwIpcError('INVALID_PARAMS', `${key} must be an integer`);
    }
    if (value < 0) throwIpcError('INVALID_PARAMS', `${key} must be >= 0`);
    if (value > MAX_DELEGATION_DEPTH_CAP) {
      throwIpcError('INVALID_PARAMS', `${key} must be <= ${MAX_DELEGATION_DEPTH_CAP}`);
    }
    return value;
  }
  if (key === 'processPriority') {
    if (typeof value !== 'string'
      || !(AGENT_RESOURCE_PRIORITIES as readonly string[]).includes(value)) {
      throwIpcError('INVALID_PARAMS', `${key} must be one of ${AGENT_RESOURCE_PRIORITIES.join('/')}`);
    }
    return value as AgentResourceSettings['processPriority'];
  }
  if (typeof value !== 'boolean') {
    throwIpcError('INVALID_PARAMS', `${key} must be a boolean`);
  }
  return value;
}

export function createAgentResourceSettingsIpc(deps: AgentResourceSettingsIpcDeps) {
  const wire = () => {
    const state = deps.readState();
    return {
      ...state.value,
      isCustomized: state.isCustomized,
      customizedKeys: state.customizedKeys,
      defaults: state.defaults,
    };
  };

  return {
    get(event: unknown) {
      deps.assertTrustedSender(event);
      return wire();
    },

    set(event: unknown, body: unknown) {
      deps.assertTrustedSender(event);
      const b = body as Record<string, unknown> | null | undefined;
      if (!b || typeof b.key !== 'string') throwIpcError('INVALID_PARAMS', 'key required');
      if (!isAgentResourceSettingKey(b.key)) {
        throwIpcError('INVALID_PARAMS', `unknown key: ${b.key}`);
      }
      const value = validateAgentResourceSettingValue(b.key, b.value);
      try {
        deps.write(b.key, value);
      } catch (error) {
        const fsError = error instanceof Error
          ? error as NodeJS.ErrnoException & { path?: unknown; dest?: unknown }
          : undefined;
        if (fsError?.name !== 'AbortError' && fsError?.syscall !== 'unlink') {
          const code = workdirDiagnosticErrorCode(error);
          const paths = code === 'UNKNOWN' ? [] : [fsError?.path, fsError?.dest].flatMap(
            (file) => typeof file === 'string' ? [maskPath(file)] : [],
          );
          const detail = describeErrorChain(error instanceof SyntaxError
            ? error
            : [code, ...paths].join(' '));
          log.warn('agent resource settings write failed', detail);
        }
        throwIpcError('INTERNAL', 'agent resource settings write failed');
      }
      return wire();
    },

    reset(event: unknown) {
      deps.assertTrustedSender(event);
      try {
        deps.reset();
      } catch {
        throwIpcError('INTERNAL', 'agent resource settings reset failed');
      }
      return wire();
    },
  };
}
