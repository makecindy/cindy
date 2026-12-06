/**
 * Host IPC bindings for the `maker-agent-resource-settings` family:
 * - `maker:agent-resource-settings:get`
 * - `maker:agent-resource-settings:reset`
 * - `maker:agent-resource-settings:set`
 *
 * The Desktop IPC body already validates every key and wraps storage failures;
 * the Host reuses it for set and reset with the same profile store the agent
 * runtime reads. Get is a read and stays allowed during a profile hold, so it
 * must not write: it inspects the file without the store's compatibility repair
 * (which deletes an unparsable file) and refuses an unreadable one with its
 * bytes untouched. Only set and reset, admitted as writes, replace such a file.
 */

import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createAgentResourceSettingsIpc } from '../../../desktop/src/main/maker-ipc/agent-resource-settings-ipc.js';
import {
  agentResourceSettingsDefaults,
  inspectAgentResourceSettings,
  readAgentResourceSettingsState,
  resetAgentResourceSettings,
  writeAgentResourceSetting,
} from '../../../desktop/src/main/maker-host/agent-resource-settings-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

interface AgentResourceWire {
  maxConcurrentCommands: number;
  processPriority: 'normal' | 'low' | 'lowest';
  capToolchainThreads: boolean;
  isCustomized: boolean;
  customizedKeys: string[];
  defaults: { maxConcurrentCommands: number; processPriority: 'normal' | 'low' | 'lowest'; capToolchainThreads: boolean };
}

const AGENT_RESOURCE_VALUES_FIELDS = {
  maxConcurrentCommands: 'required',
  processPriority: 'required',
  capToolchainThreads: 'required',
} as const satisfies ResultFields<AgentResourceWire['defaults']>;

const AGENT_RESOURCE_WIRE_FIELDS = {
  maxConcurrentCommands: 'required',
  processPriority: 'required',
  capToolchainThreads: 'required',
  isCustomized: 'required',
  customizedKeys: 'required',
  defaults: 'required',
} as const satisfies ResultFields<AgentResourceWire>;

export const AGENT_RESOURCE_SETTINGS_RESULT_FIELDS: HostIpcResultFields = {
  'maker:agent-resource-settings:get': { result: AGENT_RESOURCE_WIRE_FIELDS, 'result.defaults': AGENT_RESOURCE_VALUES_FIELDS },
  'maker:agent-resource-settings:reset': { result: AGENT_RESOURCE_WIRE_FIELDS, 'result.defaults': AGENT_RESOURCE_VALUES_FIELDS },
  'maker:agent-resource-settings:set': { result: AGENT_RESOURCE_WIRE_FIELDS, 'result.defaults': AGENT_RESOURCE_VALUES_FIELDS },
};

export interface AgentResourceSettingsIpcDeps {
  agentResourceSettings: {
    isOwnerCurrent(owner: HostIpcOwnerStamp): boolean;
    isOwnerBoundaryPending(): boolean;
  };
}

export function agentResourceSettingsIpcBindings(
  { agentResourceSettings: deps }: AgentResourceSettingsIpcDeps,
): Record<string, HostIpcBinding> {
  const ipc = createAgentResourceSettingsIpc({
    // The generic route admits only the local profile bearer, and the entry
    // declares the trusted-renderer sender kind; there is no renderer event here.
    assertTrustedSender: () => {},
    readState: readAgentResourceSettingsState,
    write: writeAgentResourceSetting as Parameters<typeof createAgentResourceSettingsIpc>[0]['write'],
    reset: resetAgentResourceSettings,
  });

  const inspectedWire = (): AgentResourceWire => {
    const inspected = inspectAgentResourceSettings();
    if (inspected.status !== 'ready') {
      throwIpcError('PRECONDITION_FAILED', 'Agent resource settings file is unreadable; reset to repair it');
    }
    const customizedKeys = (Object.keys(inspected.sources) as Array<keyof typeof inspected.sources>)
      .filter(key => inspected.sources[key] !== 'default');
    return {
      ...inspected.value,
      isCustomized: customizedKeys.length > 0,
      customizedKeys,
      defaults: agentResourceSettingsDefaults(),
    };
  };

  const assertCurrent = (ctx: HostIpcHandlerContext) => {
    if (deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(ctx.owner)) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
  };

  return {
    'maker:agent-resource-settings:get': (_args, ctx) => {
      assertCurrent(ctx);
      return inspectedWire();
    },
    'maker:agent-resource-settings:reset': (_args, ctx) => {
      assertCurrent(ctx);
      return ipc.reset(undefined);
    },
    'maker:agent-resource-settings:set': ([body], ctx) => {
      assertCurrent(ctx);
      return ipc.set(undefined, body);
    },
  };
}
