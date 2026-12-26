import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createHostSessionDirectories } from '../../assembly/session-control.js';
import { orcaMemberOperations } from '../../assembly/orca-profile-operations.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { HostOrca } from '../orca.js';
import { captureLocalRuntime, type LocalRuntimePorts } from './sessionRecordsRuntime.js';

type DirectoryPorts = Parameters<typeof createHostSessionDirectories>[0];
interface MemberPorts extends LocalRuntimePorts, Pick<DirectoryPorts, 'getMaker' | 'persistSessionFields' | 'profileHoldReason'> {
  getOrca(): HostOrca | null | undefined;
}

export function createMemberControlRuntime(ports: MemberPorts) {
  const account = captureLocalRuntime(ports);
  function members(context: HostIpcHandlerContext) {
    const orca = ports.getOrca();
    if (!orca) throwIpcError('PRECONDITION_FAILED', 'Orca unavailable');
    const maker = ports.getMaker();
    const scope = account.request(context, () => {
      if (ports.getOrca() !== orca || ports.getMaker() !== maker)
        throwIpcError('PRECONDITION_FAILED', 'Original team runtime retired');
    });
    return orcaMemberOperations<never>((operation, target) => {
      const check = orca.captureMemberRequest(scope.assertCurrent, target);
      return scope.run(() => orca.controllerInvoke(check, () => operation({
        ...orca.memberPorts,
        runAssignmentOnce(params, send) {
          check();
          return orca.memberPorts.runAssignmentOnce(params, send);
        },
      }, check)));
    });
  }
  return {
    async setExtraDirs(context: HostIpcHandlerContext, session: unknown, dirs: unknown) {
      if (typeof session !== 'string' || !session || !Array.isArray(dirs) || !dirs.every(dir => typeof dir === 'string'))
        throwIpcError('INVALID_PARAMS', 'Session and directory list required');
      const maker = ports.getMaker();
      const scope = account.request(context, () => {
        if (ports.getMaker() !== maker) throwIpcError('PRECONDITION_FAILED', 'Session runtime retired');
      });
      const writer = { profile: account.profile, assertCurrent: scope.assertCurrent };
      const directories = createHostSessionDirectories({
        getMaker: () => maker, profileHoldReason: () => ports.profileHoldReason(),
        profileHoldGeneration: () => ports.profileHoldGeneration(),
        persistSessionFields: (id, patch, check) => ports.persistSessionFields(id, patch, check),
        admission: { profile: account.profile, current: () => writer },
      });
      return scope.run(() => directories.setExtraDirs(session, [...dirs]));
    },
    async disableOrca(context: HostIpcHandlerContext, lead: unknown) {
      return members(context).disableOrca(lead);
    },
    async dispatchAssignment(context: HostIpcHandlerContext, ...args: Parameters<ReturnType<typeof members>['dispatchAssignment']>) {
      return members(context).dispatchAssignment(...args);
    },
    retire: account.retire,
  };
}
