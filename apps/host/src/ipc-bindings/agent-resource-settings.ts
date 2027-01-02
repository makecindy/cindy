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
  maxDelegationDepth?: number;
  saveWhenPowerIsShort?: boolean;
  isCustomized: boolean;
  customizedKeys: string[];
  defaults: { maxConcurrentCommands: number; processPriority: 'normal' | 'low' | 'lowest'; capToolchainThreads: boolean; maxDelegationDepth?: number; saveWhenPowerIsShort?: boolean };
}

const AGENT_RESOURCE_VALUES_FIELDS = {
  maxConcurrentCommands: 'required',
  processPriority: 'required',
  capToolchainThreads: 'required',
  maxDelegationDepth: 'optional',
  saveWhenPowerIsShort: 'optional',
} as const satisfies ResultFields<AgentResourceWire['defaults']>;

const AGENT_RESOURCE_WIRE_FIELDS = {
  maxConcurrentCommands: 'required',
  processPriority: 'required',
  capToolchainThreads: 'required',
  maxDelegationDepth: 'optional',
  saveWhenPowerIsShort: 'optional',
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
    assertTrustedSender: () => {},
    readState: readAgentResourceSettingsState,
    write: (key, value) => writeAgentResourceSetting(key, value, { repairMalformedFile: true }),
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
