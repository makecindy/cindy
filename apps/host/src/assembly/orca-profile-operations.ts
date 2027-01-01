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

type MemberOperation<T> = (team: HostOperationSources<unknown>['team'], check: () => void) => Promise<T>;
export type MemberTarget = { lead: unknown; worker: unknown };
type RunMember = <T>(operation: MemberOperation<T>, target?: MemberTarget) => Promise<T>;

export function admittedOperation<T>(lease: OperationAdmissionLease | undefined, operation: (check: () => void) => Promise<T>, assertRequest?: () => void) {
  if (!lease) throwIpcError('PRECONDITION_FAILED', 'Host admission lease required');
  return lease.run(async checkLease => {
    const check = assertRequest ? () => { checkLease(); assertRequest(); } : checkLease;
    check();
    const result = await operation(check);
    check();
    return result;
  });
}

export function orcaMemberOperations<Event>(run: RunMember) {
  return {
    enableOrca: (event: Event, lead: unknown, options: unknown) => run((team, check) => createOrcaMemberCommands(team, check).enable(event, lead, options)),
    disableOrca: (lead: unknown) => run((team, check) => createOrcaMemberCommands(team, check).disable(lead)),
    createWorker: (event: Event, body: unknown) => run((team, check) => createOrcaMemberCommands(team, check).create(event, body)),
    dispatchAssignment: (...args: Parameters<ReturnType<typeof createOrcaMemberCommands>['dispatch']>) =>
      run((team, check) => createOrcaMemberCommands(team, check).dispatch(...args), { lead: args[0], worker: args[1] }),
  };
}

export function createHostOrcaProfileOperations<Event>(
  sources: (assertCurrent: () => void) => HostOperationSources<Event> & {
    worker: HostOperationSources<Event>['worker'] & { assertDeliveryCurrent?: () => void };
  },
  lease?: OperationAdmissionLease,
) {
  function admitted<T>(operation: (source: HostOperationSources<Event>, assertCurrent: () => void) => T | Promise<T>) {
    return admittedOperation(lease, async check => operation(sources(check), check));
  }

  function workerCommand(name: 'acknowledgeDone' | 'archive', body: unknown) {
    if (!lease) throwIpcError('PRECONDITION_FAILED', 'Host admission lease required');
    return lease.run(async check => {
      check();
      const worker = sources(check).worker;
      const result = await createOrcaWorkerLifecycleCommands(worker)[name](body);
      (worker.assertDeliveryCurrent ?? check)();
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
    ...orcaMemberOperations<Event>(operation => admitted((s, check) => operation(s.team, check))),
    acknowledgeDone: (body: unknown) => workerCommand('acknowledgeDone', body),
    archiveWorker: (body: unknown) => workerCommand('archive', body),
  };
}
