import type { BindOrcaCatalogTarget } from '../../../desktop/src/main/device-link/orcaCatalogAuthority.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { readMemberProjectLabel } from '../../../desktop/src/main/maker-ipc/orcaMemberProjectsCore.js';
import { throwOrcaServiceFailure } from '../../../desktop/src/main/maker-ipc/orcaServiceFailure.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostOrca } from '../agent/orca.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly memberOrca?: () => HostOrca | null;
    readonly memberCatalogAccess?: () => BindOrcaCatalogTarget | undefined;
  }
}

type MemberRead = (orca: HostOrca, args: readonly unknown[], request: Parameters<HostIpcBinding>[1],
  check: () => void, db: CurrentDbClientSnapshot) => Promise<unknown>;

function bind(ctx: HostAssemblyContext, run: MemberRead): HostIpcBinding {
  return (args, request) => {
    const orca = ctx.memberOrca?.();
    const db = getCurrentDbClientSnapshot();
    const current = () => {
      const stamp = ctx.localDbAdmission.readOwnerStamp();
      return !!db && db.userId === request.owner.dataOwnerId && getCurrentDbClientSnapshot() === db &&
        stamp.dataOwnerId === request.owner.dataOwnerId && stamp.ownerGeneration === request.owner.ownerGeneration &&
        !ctx.localDbAdmission.isOwnerBoundaryPending() && ctx.memberOrca?.() === orca && !request.signal.aborted;
    };
    const check = () => {
      request.assertCallerAuthorized?.();
      if (!current()) throwIpcError('OWNER_CHANGED', 'Team owner changed');
    };
    check();
    if (!orca) throwIpcError('PRECONDITION_FAILED', 'Collaboration is unavailable');
    request.registerReplyCheck?.(current);
    return orca.controllerInvoke(check, () => run(orca, args, request, check, db!));
  };
}
const PROBE_RESULT_FIELDS = {
  directory: 'required', baseRepo: 'required', branch: 'required', exists: 'required', dirty: 'required', isWorktree: 'required',
  worktreeName: 'optional', headState: 'optional', commonDir: 'required', checkoutRoot: 'required', realDirectory: 'required',
} as const;
const PROJECT_RESULT_FIELDS = { path: 'required', name: 'required', description: 'required', missing: 'required' } as const;

export const orcaMembersAssembly = {
  family: 'orca-members', ports: { memberOrca: 'lazy', memberCatalogAccess: 'lazy' },
  replyChannels: ['maker:orca:execution-devices', 'maker:mark-orca-role', 'maker:worker:project-context',
    'maker:worker:project-label', 'maker:worker:switch-focus', 'maker:worker:update'],
  replyScope: ctx => captureReplyIdentity(() => ctx.memberOrca?.()),
  resultFields: {
    'maker:orca:execution-devices': {
      result: { devices: 'required' },
      'result.devices[]': { deviceId: 'required', name: 'required', platform: 'required', supported: 'required',
        supportsAgentDevice: 'optional', supportsModelGroup: 'optional', supportsCompanionWorker: 'optional' },
    },
    'maker:worker:project-context': {
      'result|0': PROBE_RESULT_FIELDS,
      'result|1': { recordedDirectory: 'required', inherited: 'required', selected: 'required', dialogue: 'required', projects: 'required' },
      'result|1.inherited': PROBE_RESULT_FIELDS,
      'result|1.selected': PROBE_RESULT_FIELDS,
      'result|1.projects[]': PROJECT_RESULT_FIELDS,
    },
    'maker:worker:project-label': { result: { name: 'required', path: 'required' } },
    'maker:worker:switch-focus': { result: { ok: 'required', workerId: 'required' } },
    'maker:worker:update': { result: { ok: 'required', workerId: 'required', role: 'required', label: 'required' } },
  },
  bind: ctx => ({
    'maker:orca:execution-devices': bind(ctx, async (orca, _args, request) => {
      const bindTarget = ctx.memberCatalogAccess?.();
      if (!bindTarget) throwIpcError('PRECONDITION_FAILED', 'Device directory is unavailable');
      const devices = await orca.remoteWorkers.listExecutionDevices();
      const guards = devices.map(device => ({ device, current: bindTarget(device.deviceId) })).filter(row => row.current?.());
      request.registerReplyCheck?.(() => guards.every(row => row.current?.()));
      return { devices: guards.map(row => row.device) };
    }),
    'maker:mark-orca-role': bind(ctx, (orca, [id, role]) => orca.markMemberRole(id, role)),
    'maker:worker:project-context': bind(ctx, (orca, [id, directory], request) => orca.projectContext(id, directory, request)),
    'maker:worker:project-label': bind(ctx, (_orca, [id], request, check, db) =>
      readMemberProjectLabel(db, id, check, request.checkBeforeReply)),
    'maker:worker:switch-focus': bind(ctx, async (orca, [raw]) => {
      const body = raw as { leadSessionId: string; workerIdOrLabel: string };
      const result = await orca.switchFocus(body.leadSessionId, body.workerIdOrLabel);
      if (!result.ok) throwOrcaServiceFailure(result);
      return result;
    }),
    'maker:worker:update': bind(ctx, (orca, [raw]) => orca.updateMember(raw)),
  }),
} satisfies HostFamilyAssembly;
