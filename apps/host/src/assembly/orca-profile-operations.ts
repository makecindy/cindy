import { createOrcaMemberCommands } from '../../../desktop/src/main/maker-ipc/orcaMemberCommandsCore.js';
import { createOrcaWorkerLifecycleCommands } from '../../../desktop/src/main/maker-ipc/orcaWorkerLifecycleCore.js';
import { createSchedulePreRunCommands } from '../../../desktop/src/main/maker-ipc/schedulePreRunCommandsCore.js';
import { createModelAccessRotate } from '../../../desktop/src/main/model-access/rotateCore.js';
import { applyModelGroupSwitchOffer, type SwitchOfferApplier } from '../../../desktop/src/main/model-groups/switchOfferCore.js';
import { createAgentProcessTermination } from '../../../desktop/src/main/process-monitor/terminateAgentCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface OperationAdmissionLease {
  run<T>(operation: (assertCurrent: () => void) => Promise<T>): Promise<T>;
}

interface HostOperationSources<Event> {
  team: Parameters<typeof createOrcaMemberCommands>[0];
  worker: Parameters<typeof createOrcaWorkerLifecycleCommands>[0];
  schedule: Parameters<typeof createSchedulePreRunCommands<Event>>[0];
  rotate: Parameters<typeof createModelAccessRotate>[0];
  terminate: Parameters<typeof createAgentProcessTermination>[0];
  isRemote(event: Event): boolean;
  switchOfferApplier(): SwitchOfferApplier | null;
}

export function createHostOrcaProfileOperations<Event>(
  sources: (assertCurrent: () => void) => HostOperationSources<Event>,
  lease?: OperationAdmissionLease,
) {
  function admitted<T>(operation: (source: HostOperationSources<Event>, assertCurrent: () => void) => T | Promise<T>) {
    if (!lease) throwIpcError('PRECONDITION_FAILED', 'Host admission lease required');
    return lease.run(async assertCurrent => {
      assertCurrent();
      const result = await operation(sources(assertCurrent), assertCurrent);
      assertCurrent();
      return result;
    });
  }

  return {
    rotate: () => admitted(s => createModelAccessRotate(s.rotate)()),
    applySwitchOffer: (event: Event, raw: unknown) =>
      admitted(s => applyModelGroupSwitchOffer(raw, s.isRemote(event), () => s.switchOfferApplier())),
    generatePreRunHook: (event: Event, payload: unknown) => admitted((s, check) => createSchedulePreRunCommands(s.schedule, check).generate(event, payload)),
    testPreRunHook: (payload: unknown) => admitted((s, check) => createSchedulePreRunCommands(s.schedule, check).test(payload)),
    terminateAgent: (request: unknown) => admitted(s => createAgentProcessTermination(s.terminate)(request)),
    enableOrca: (event: Event, lead: unknown, options: unknown) => admitted((s, check) => createOrcaMemberCommands(s.team, check).enable(event, lead, options)),
    disableOrca: (lead: unknown) => admitted((s, check) => createOrcaMemberCommands(s.team, check).disable(lead)),
    createWorker: (event: Event, body: unknown) => admitted((s, check) => createOrcaMemberCommands(s.team, check).create(event, body)),
    dispatchAssignment: (...args: Parameters<ReturnType<typeof createOrcaMemberCommands>['dispatch']>) =>
      admitted((s, check) => createOrcaMemberCommands(s.team, check).dispatch(...args)),
    acknowledgeDone: (body: unknown) => admitted(s => createOrcaWorkerLifecycleCommands(s.worker).acknowledgeDone(body)),
    archiveWorker: (body: unknown) => admitted(s => createOrcaWorkerLifecycleCommands(s.worker).archive(body)),
  };
}
