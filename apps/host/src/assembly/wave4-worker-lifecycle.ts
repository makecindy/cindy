import type { PrCheckDiagnosis } from '@cindy/maker-shared/schedule-model';
import type { PreRunHookResult } from '../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { GIT_REVIEW_RESULT_FIELDS } from '../ipc-bindings/git-review.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4WorkerLifecycle } from './wiring/wave4-worker-lifecycle.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly workerLifecycleRequest: ReturnType<typeof wireWave4WorkerLifecycle>['workerLifecycleRequest'];
  }
}

const discard = {
  result: { data: 'required', operation: 'required' },
  ...Object.fromEntries(Object.entries(GIT_REVIEW_RESULT_FIELDS['git-review:get'])
    .map(([key, value]) => [key.replace(/^result/, 'result.data'), value])),
  'result.operation': { action: 'required', succeeded: 'required', failed: 'required', partial: 'required' },
  'result.operation.failed[]': { path: 'required', error: 'required', stderr: 'optional' },
} as const;
const worker = { result: { ok: 'required', workerId: 'optional' } } as const;
const roleModelFields = {
  agent: 'required', agentDeviceId: 'required', model: 'required', effort: 'required',
  fast: 'required', providerId: 'required', modelGroup: 'optional', routeTaskEffort: 'optional',
} as const;
const rolePluginEngineFields = {
  providerId: 'required', model: 'required', effort: 'optional', agentDeviceId: 'required',
  modelGroup: 'optional', routeTaskEffort: 'optional',
} as const;
const roleAgentModelFields = {
  model: 'required', effort: 'required', fast: 'required', providerId: 'required',
} as const;

type TestPreRunHookWireResult = Pick<
  PreRunHookResult,
  | 'status' | 'decision' | 'exitCode' | 'durationMs'
  | 'stdout' | 'stderr' | 'stdoutTruncated' | 'stderrTruncated'
  | 'timedOut' | 'aborted' | 'spawnError' | 'error'
  | 'checkSucceeded' | 'recheckPending' | 'nextCheckAt'
> & {
  prCheckDiagnosis?: PrCheckDiagnosis;
};

type TestPreRunHookLegacyWireResult = Omit<TestPreRunHookWireResult, 'recheckPending'>;
const testPreRunHookLegacyFields = {
  status: 'required', decision: 'required', exitCode: 'required', durationMs: 'required',
  stdout: 'required', stderr: 'required', stdoutTruncated: 'required', stderrTruncated: 'required',
  timedOut: 'required', aborted: 'required', spawnError: 'optional', error: 'optional',
  checkSucceeded: 'optional', nextCheckAt: 'optional', prCheckDiagnosis: 'optional',
} satisfies ResultFields<TestPreRunHookLegacyWireResult>;
const prCheckDiagnosisFields = {
  kind: 'required', host: 'optional', device: 'required', failures: 'required', retryAt: 'required',
} satisfies ResultFields<PrCheckDiagnosis>;
function withoutRecheckPending(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result) || !('recheckPending' in result)) return result;
  const { recheckPending: _recheckPending, ...legacy } = result as Record<string, unknown>;
  return legacy;
}

export const wave4WorkerLifecycleAssembly = {
  family: 'wave4-worker-lifecycle',
  ports: { workerLifecycleRequest: 'lazy' },
  resultFields: {
    'git-review:discard-all': discard,
    'git-review:discard-all:v2': discard,
    'git-review:discard-all:v3': discard,
    'git-review:discard-file': discard,
    'git-review:discard-file:v2': discard,
    'git-review:discard-file:v3': discard,
    'git-review:discard-hunk': discard,
    'git-review:discard-hunk:v2': discard,
    'maker:schedule:test-pre-run-hook': {
      result: testPreRunHookLegacyFields,
      'result.prCheckDiagnosis': prCheckDiagnosisFields,
    },
    'maker:schedule:test-pre-run-hook:v2': {
      result: { ...testPreRunHookLegacyFields, recheckPending: 'optional' } satisfies ResultFields<TestPreRunHookWireResult>,
      'result.prCheckDiagnosis': prCheckDiagnosisFields,
    },
    'maker:session:disable-orca': { result: { ok: 'required' } },
    'maker:worker-permission-preference': {
      result: {
        defaultMode: 'required', override: 'required',
        canSkipFullAccessConfirmation: 'optional', followsLeadPermissionDefault: 'optional',
      },
    },
    'maker:worker-roles:apply': { result: { ok: 'required' } },
    'maker:worker-roles:get': {
      result: { roles: 'required', defaults: 'optional' },
      'result.roles[]': {
        role: 'required', task: 'optional', permission: 'optional', model: 'optional',
        pluginEngine: 'optional', modelGroup: 'optional', routeTaskEffort: 'optional',
      },
      'result.roles[].model': roleModelFields,
      'result.roles[].pluginEngine': rolePluginEngineFields,
      'result.defaults': {
        agent: 'required', permission: 'required', agents: 'required', model: 'optional',
        pluginEngine: 'optional', modelGroup: 'optional', routeTaskEffort: 'optional',
      },
      'result.defaults.agents': { codex: 'required', 'claude-code': 'required', pi: 'required' },
      'result.defaults.agents.codex': roleAgentModelFields,
      'result.defaults.agents.claude-code': roleAgentModelFields,
      'result.defaults.agents.pi': roleAgentModelFields,
      'result.defaults.model': roleModelFields,
      'result.defaults.pluginEngine': rolePluginEngineFields,
    },
    'maker:worker:acknowledge-done': worker,
    'maker:worker:archive': worker,
    'maker:worker:create': {
      result: {
        ok: 'required', workerId: 'required', workerSessionId: 'required',
        softLimitExceeded: 'required', dispatched: 'optional', dispatchOutcome: 'optional',
      },
    },
    'process-monitor:terminate-agent': { result: { pid: 'required', kind: 'required' } },
  },
  bind(ctx) {
    const capture = ctx.workerLifecycleRequest;
    const operation = (name: string): HostIpcBinding => (args, request) => {
      const run = capture(request).operation('workerLifecycle', name);
      if (!run) throwIpcError('PRECONDITION_FAILED', 'Worker operation unavailable');
      return run(args);
    };
    const sessionTool = (name: string): HostIpcBinding => (args, request) => {
      const run = capture(request).operation('sessionTools', name);
      if (!run) throwIpcError('PRECONDITION_FAILED', 'Worker operation unavailable');
      return run(args);
    };
    return {
      'git-review:discard-all': ([input], req) => capture(req).git('git-review:discard-all', input),
      'git-review:discard-all:v2': ([input], req) => capture(req).git('git-review:discard-all', input),
      'git-review:discard-all:v3': ([input], req) => capture(req).git('git-review:discard-all:v3', input),
      'git-review:discard-file': ([input], req) => capture(req).git('git-review:discard-file', input),
      'git-review:discard-file:v2': ([input], req) => capture(req).git('git-review:discard-file', input),
      'git-review:discard-file:v3': ([input], req) => capture(req).git('git-review:discard-file:v3', input),
      'git-review:discard-hunk': ([input], req) => capture(req).git('git-review:discard-hunk', input),
      'git-review:discard-hunk:v2': ([input], req) => capture(req).git('git-review:discard-hunk:v2', input),
      'git-review:push': ([input], req) => capture(req).git('git-review:push', input),
      'git-review:push:v2': ([input], req) => capture(req).git('git-review:push:v2', input),
      'maker:schedule:generate-pre-run-hook': operation('maker:schedule:generate-pre-run-hook'),
      'maker:schedule:generate-pre-run-hook:v2': operation('maker:schedule:generate-pre-run-hook'),
      'maker:schedule:test-pre-run-hook': async (args, req) =>
        withoutRecheckPending(await operation('maker:schedule:test-pre-run-hook')(args, req)),
      'maker:schedule:test-pre-run-hook:v2': operation('maker:schedule:test-pre-run-hook'),
      'maker:session:disable-orca': operation('maker:session:disable-orca'),
      'maker:set-extra-dirs': operation('maker:set-extra-dirs'),
      'maker:worker-permission-preference': sessionTool('maker:worker-permission-preference'),
      'maker:worker-roles:apply': operation('maker:worker-roles:apply'),
      'maker:worker-roles:get': operation('maker:worker-roles:get'),
      'maker:worker:acknowledge-done': ([input], req) => capture(req).acknowledgeDone(input),
      'maker:worker:archive': ([input], req) => capture(req).archive(input),
      'maker:worker:create': operation('maker:worker:create'),
      'maker:worker:dispatch-ui-assignment': operation('maker:worker:dispatch-ui-assignment'),
      'process-monitor:terminate-agent': ([input], req) => capture(req).terminate(input),
    };
  },
} satisfies HostFamilyAssembly;
