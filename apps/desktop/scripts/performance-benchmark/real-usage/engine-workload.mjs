import { runNativeEngineWorkload } from './engine-workload-native.mjs';

/** C suite entry: retain existing candidate launch/onPage/live-turn/native verification ownership. */
export async function runEngineWorkload(input) {
  const { ctx, workload } = input;
  const variant = workload.window.variant;
  if (
    !variant ||
    !['pi', 'codex', 'claude-code'].includes(variant.engine) ||
    !['ordinary', 'buddy', 'worker'].includes(variant.mode) ||
    !['direct', 'proxy'].includes(variant.route)
  )
    return { blocked: 'Missing or invalid authoritative window.variant' };
  if (workload.config.adapter === 'isolated-native') return runNativeEngineWorkload(input);
  if (workload.config.adapter !== 'candidate')
    return { blocked: 'Unsupported engine workload adapter' };
  const { isLocalCandidate, runLocalCandidateWorkload } =
    await import('./engine-workload-local.mjs');
  if (isLocalCandidate(workload)) return runLocalCandidateWorkload(input);
  const { ensureWorkloadCandidate } = await import('./account-scene.mjs');
  await ensureWorkloadCandidate(ctx, input.root);
  const { runProductOwnerWorkload } = await import('./engine-workload-product.mjs');
  return runProductOwnerWorkload(input);
}
