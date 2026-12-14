import type { AgentBinaryKind } from '../../../desktop/src/main/agent-binaries/binaryStatus.js';
import type { AgentBinaryVersionResult } from '../../../desktop/src/main/agent-binaries/binaryVersionCore.js';
import type { createHostHarnessVersionReader } from '../agent/harness-version.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerBinaryVersionDeps {
  readHarnessVersion: ReturnType<typeof createHostHarnessVersionReader>;
}

export const MAKER_BINARY_VERSION_RESULT_FIELDS = {
  'maker:agent:binary-version': {
    result: {
      kind: 'required', binaryPath: 'required', version: 'required', latestVersion: 'required',
      updateAvailable: 'required', latestCheckFailed: 'required', error: 'optional',
    } satisfies ResultFields<AgentBinaryVersionResult>,
  },
} satisfies HostIpcResultFields;

export function makerBinaryVersionIpcBindings(deps: MakerBinaryVersionDeps): Record<string, HostIpcBinding> {
  return {
    'maker:agent:binary-version': ([kind, options], { signal }) =>
      deps.readHarnessVersion(kind as AgentBinaryKind, (options as { checkLatest?: boolean } | undefined)?.checkLatest === true, signal),
  };
}
