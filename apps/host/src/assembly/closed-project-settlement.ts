import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { grantLocalScheduleHook, prepareProjectHook } from '../../../desktop/src/main/scheduler-host/projectHookAuthorizationCore.js';
import { reconcileProjectSettlement, settleProjectConfiguration, type ProjectSettlementPorts, type SettlementPlan } from '../agent/project-settlement.js';
import { verifyDirIdentity } from '../device-link/fsDomainKey.js';

type HookDefinition = Parameters<typeof grantLocalScheduleHook>[1];

interface LocalProjectPorts extends ProjectSettlementPorts {
  owner: string;
  device: string;
  stateDirectory: string;
  managedScriptRoot: string;
  captureExecutorFence(): (() => void) | null;
}

export function createClosedProjectSettlement(ports: LocalProjectPorts) {
  const authority = (action: string) => {
    const { dev, ino, birthtimeNs } = ports.root.identity;
    return {
      action, owner: ports.owner, device: ports.device, root: ports.root.physicalPath,
      rootIdentity: [dev, ino, birthtimeNs].join(':'), stateDirectory: ports.stateDirectory,
      managedScriptRoot: ports.managedScriptRoot,
      assertCurrent() {
        ports.assertWritable();
        if (verifyDirIdentity(ports.root).kind !== 'current')
          throw createIpcError('PRECONDITION_FAILED', 'Project execution root changed');
      },
    };
  };

  return {
    grant(action: string, hook: HookDefinition) {
      return grantLocalScheduleHook(authority(action), hook);
    },
    async settle<T>(prepare: (bytes: Buffer | null) => Promise<SettlementPlan<T>>, hook?: {
      action: string; definition: HookDefinition; grant?: string; source: 'new' | 'shared'; plan: unknown;
    }) {
      const prepared = hook && prepareProjectHook({
        ...hook, authority: authority(hook.action), hook: hook.definition, executionFence: () => ports.captureExecutorFence(),
      });
      if (prepared && prepared.kind !== 'authorized') return prepared;
      const fenced = prepared ? {
        ...ports, assertWritable() { prepared.beforeDispatch(); },
      } : ports;
      const value = await settleProjectConfiguration(fenced, async bytes => {
        const plan = await prepare(bytes);
        if (plan.next !== null) {
          const config: unknown = JSON.parse(plan.next);
          if (!config || typeof config !== 'object' || !('schedules' in config) || !Array.isArray(config.schedules))
            throw createIpcError('INVALID_PARAMS', 'Invalid project schedule configuration');
          for (const schedule of config.schedules) {
            if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule))
              throw createIpcError('INVALID_PARAMS', 'Invalid project schedule entry');
            if (schedule.preRunHook != null && (!hook || schedule.id !== hook.action ||
                schedule.preRunHook.command !== hook.definition.command || schedule.preRunHook.timeoutMs !== hook.definition.timeoutMs))
              throw createIpcError('PERMISSION_DENIED', 'Project schedule hook has no matching local grant');
          }
        }
        return plan;
      });
      return { kind: 'settled', value } as const;
    },
    reconcile(prove: Parameters<typeof reconcileProjectSettlement>[1]) {
      return reconcileProjectSettlement(ports, prove);
    },
  };
}
