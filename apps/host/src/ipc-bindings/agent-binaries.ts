import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { PiKernelManager } from '../../../desktop/src/main/agent-binaries/pi-kernel-manager.js';
import type { DownloadProgress } from '../../../desktop/src/shared/downloadProgress.js';
import type { PiKernelCheck, PiKernelRelease, PiKernelState } from '../../../desktop/src/shared/piKernel.js';
import { createPiKernelIpc } from '../../../desktop/src/main/maker-ipc/pi-kernel-core.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

const releaseFields = {
  version: 'required', size: 'optional', publishedAt: 'optional', releaseUrl: 'optional',
} satisfies ResultFields<PiKernelRelease>;
const checkFields = { release: 'required', checkedAt: 'required', error: 'required' } satisfies ResultFields<PiKernelCheck>;
const piStateFields = {
  result: {
    currentVersion: 'required', selectedVersion: 'optional', nextVersion: 'optional', error: 'optional',
    restartRequired: 'required', official: 'required', upstream: 'required', operation: 'required',
  } satisfies ResultFields<PiKernelState>,
  'result.official': checkFields,
  'result.official.release': releaseFields,
  'result.upstream': checkFields,
  'result.upstream.release': releaseFields,
  'result.operation': {
    source: 'required', phase: 'required', download: 'optional',
  } satisfies ResultFields<NonNullable<PiKernelState['operation']>>,
  'result.operation.download': {
    phase: 'required', loaded: 'required', total: 'required', percent: 'required', speedBps: 'required',
    etaSeconds: 'required', attempt: 'optional', retryReason: 'optional',
  } satisfies ResultFields<DownloadProgress>,
};
export const AGENT_BINARIES_RESULT_FIELDS = {
  'maker:agent:pi-kernel-install': piStateFields,
  'maker:agent:pi-kernel-state': piStateFields,
} satisfies HostIpcResultFields;

export interface AgentBinariesIpcDeps {
  agentBinaries: {
    piKernel(): Pick<PiKernelManager, 'state' | 'check' | 'install'> | null;
    isOwnerCurrent(owner: HostIpcOwnerStamp): boolean;
    isOwnerBoundaryPending(): boolean;
    assertWritable(): void;
    profileHoldGeneration(): number;
  };
}

export function agentBinariesIpcBindings({ agentBinaries: deps }: AgentBinariesIpcDeps): Record<string, HostIpcBinding> {
  const assertCurrent = (ctx: HostIpcHandlerContext) => {
    if (deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(ctx.owner)) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
  };
  const manager = () => {
    const current = deps.piKernel();
    if (!current) throwIpcError('PRECONDITION_FAILED', 'Pi kernel manager is not ready');
    return current;
  };
  const requireManager = () => {
    if (!deps.piKernel()) throwIpcError('PRECONDITION_FAILED', 'Pi kernel manager is not ready');
  };
  const assertWritableHere = (ctx: HostIpcHandlerContext, holdGeneration: number) => {
    assertCurrent(ctx);
    deps.assertWritable();
    if (deps.profileHoldGeneration() !== holdGeneration) {
      throwIpcError('PRECONDITION_FAILED', 'Profile hold changed during the install');
    }
  };
  const ipc = createPiKernelIpc<undefined>({ assertSender: () => {}, manager });

  return {
    'maker:agent:pi-kernel-install': async ([input], ctx) => {
      assertCurrent(ctx);
      requireManager();
      const holdGeneration = deps.profileHoldGeneration();
      const state = await ipc.install(undefined, input, () => assertWritableHere(ctx, holdGeneration), ctx.signal);
      assertCurrent(ctx);
      return state;
    },
    'maker:agent:pi-kernel-state': ([check], ctx) => {
      assertCurrent(ctx);
      requireManager();
      return ipc.state(undefined, check);
    },
  };
}
