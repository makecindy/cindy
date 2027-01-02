import type { DataOwnerBroadcastScope } from '../device-link/broadcastTapCore.js';
import { getDeviceLinkInvokeContext, publishMemberChange } from '../device-link/invoke-context.js';
import type { OrcaWorkerRecord } from '../localDb/orcaTeamStore.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import { findFocusTargetWorker } from './orcaTeamService.js';
import { throwOrcaServiceFailure } from './orcaServiceFailure.js';
import { createOrcaMemberCommands, type OrcaMemberCommandPorts } from './orcaMemberCommandsCore.js';

interface OrcaTeamUiDeps extends OrcaMemberCommandPorts {
  listWorkersByLead(leadSessionId: string, view?: 'display'): Promise<OrcaWorkerRecord[]>;
  switchFocus?(leadId: string, workerIdOrLabel: string): Promise<{ ok: true; workerId: string } | { ok: false; errorCode: string; message: string }>;
  setWorkerFocus(teamId: string, workerId: string, leadId?: string, check?: () => void): Promise<void>;
  resumeFocusedWorker(worker: OrcaWorkerRecord, assertAccess?: () => void): void;
  broadcastWorkerChanged(leadSessionId: string, scope?: DataOwnerBroadcastScope): void;
}

export function registerOrcaTeamUiHandlers(registry: IpcHandlerRegistry, deps: OrcaTeamUiDeps): void {
  const commands = createOrcaMemberCommands(deps);
  registry.handle(MAKER_INVOKE.SESSION_ENABLE_ORCA, commands.enable);
  registry.handle(MAKER_INVOKE.WORKER_DISPATCH_UI_ASSIGNMENT, (_event, lead, worker, task, snapshot, wait) =>
    commands.dispatch(lead, worker, task, snapshot, wait));
  registry.handle(MAKER_INVOKE.SESSION_DISABLE_ORCA, (_event, lead) => commands.disable(lead));
  registry.handle(MAKER_INVOKE.WORKER_CREATE, commands.create);

  registry.handle(MAKER_INVOKE.WORKER_LIST, async (_e, leadSessionId: unknown) => {
    if (typeof leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    return deps.listWorkersByLead(leadSessionId, 'display');
  });

  registry.handle(MAKER_INVOKE.WORKER_SWITCH_FOCUS, async (_e, body: unknown) => {
    const b = body as Record<string, unknown> | null | undefined;
    if (!b || typeof b.leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    if (typeof b.workerIdOrLabel !== 'string')
      throwIpcError('INVALID_PARAMS', 'workerIdOrLabel required');

    if (deps.switchFocus) {
      const result = await deps.switchFocus(b.leadSessionId, b.workerIdOrLabel);
      if (!result.ok) throwOrcaServiceFailure(result);
      return result;
    }
    const workers = await deps.listWorkersByLead(b.leadSessionId);
    const target = findFocusTargetWorker(workers, b.workerIdOrLabel);
    if (!target) throwIpcError('WORKER_NOT_FOUND', `no worker matching "${b.workerIdOrLabel}"`);

    const access = getDeviceLinkInvokeContext()?.assertOrcaMemberAccess;
    if (access) {
      await deps.setWorkerFocus(target.teamId, target.id, b.leadSessionId, access);
      publishMemberChange(deps.broadcastWorkerChanged, b.leadSessionId);
      access();
    } else await deps.setWorkerFocus(target.teamId, target.id);

    if (target.status === 'idle') {
      if (access) {
        access();
        deps.resumeFocusedWorker(target, access);
      } else {
        deps.resumeFocusedWorker(target);
      }
    }

    if (!access) publishMemberChange(deps.broadcastWorkerChanged, b.leadSessionId);
    return { ok: true, workerId: target.id };
  });

  registry.handle(MAKER_INVOKE.TEAM_END, async (_e, leadSessionId: unknown) => {
    if (typeof leadSessionId !== 'string')
      throwIpcError('INVALID_PARAMS', 'leadSessionId required');
    const result = await deps.disableOrca(leadSessionId);
    deps.broadcastWorkerChanged(leadSessionId);
    return result;
  });
}
