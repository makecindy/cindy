import { runNativeEngineWorkload } from './engine-workload-native.mjs';

export async function runFaultWorkload(input) {
  const { isLocalCandidate, runLocalCandidateWorkload } =
    await import('./engine-workload-local.mjs');
  if (isLocalCandidate(input.workload)) return runLocalCandidateWorkload(input);
  if (input.workload.config.adapter !== 'isolated-native')
    return {
      blocked:
        'Fault injection only controls an owned loopback provider and child runtime, never account routes or global network',
    };
  return runNativeEngineWorkload(input, { faults: true });
}
