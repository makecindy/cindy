import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { GIT_REVIEW_RESULT_FIELDS } from '../ipc-bindings/git-review.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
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

export const wave4WorkerLifecycleAssembly = {
  family: 'wave4-worker-lifecycle',
  ports: { workerLifecycleRequest: 'lazy' },
  resultFields: {
    'git-review:discard-all': discard,
    'git-review:discard-file': discard,
    'git-review:discard-hunk': discard,
    'maker:session:disable-orca': { result: { ok: 'required' } },
    'maker:worker:acknowledge-done': worker,
    'maker:worker:archive': worker,
    'process-monitor:terminate-agent': { result: { pid: 'required', kind: 'required' } },
  },
  bind(ctx) {
    const capture = ctx.workerLifecycleRequest;
    const operation = (name: string): HostIpcBinding => (args, request) => {
      const run = capture(request).operation('workerLifecycle', name);
      if (!run) throwIpcError('PRECONDITION_FAILED', 'Worker operation unavailable');
      return run(args);
    };
    return {
      'git-review:discard-all': ([input], req) => capture(req).git('git-review:discard-all', input),
      'git-review:discard-file': ([input], req) => capture(req).git('git-review:discard-file', input),
      'git-review:discard-hunk': ([input], req) => capture(req).git('git-review:discard-hunk', input),
      'git-review:push': ([input], req) => capture(req).git('git-review:push', input),
      'maker:schedule:generate-pre-run-hook': operation('maker:schedule:generate-pre-run-hook'),
      'maker:schedule:generate-pre-run-hook:v2': operation('maker:schedule:generate-pre-run-hook'),
      'maker:session:disable-orca': operation('maker:session:disable-orca'),
      'maker:set-extra-dirs': operation('maker:set-extra-dirs'),
      'maker:worker:acknowledge-done': ([input], req) => capture(req).acknowledgeDone(input),
      'maker:worker:archive': ([input], req) => capture(req).archive(input),
      'maker:worker:dispatch-ui-assignment': operation('maker:worker:dispatch-ui-assignment'),
      'process-monitor:terminate-agent': ([input], req) => capture(req).terminate(input),
    };
  },
} satisfies HostFamilyAssembly;
