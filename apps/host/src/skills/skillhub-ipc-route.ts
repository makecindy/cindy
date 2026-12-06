import { AsyncLocalStorage } from 'node:async_hooks';
import { HOST_IPC_REJECTION } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcRoute } from '../ipc-route.mjs';

const uninstall = 'skillhub:uninstall';
const nativeSkills = new Set([uninstall, 'skillhub:retry-uninstall-cleanup',
  'skillhub:install', 'skillhub:cancel-install', 'skillhub:pick-destination', 'skillhub:pick-local', 'skillhub:import-local']);

/** Keep native window identity and the settlement exception scoped to the native SkillHub bindings. */
export function createSkillhubHostIpcRoute(deps: Parameters<typeof createHostIpcRoute>[0] & {
  allowOwnerDrainSettlement?(): boolean;
}) {
  const nativeCall = new AsyncLocalStorage<{ settling: boolean } | undefined>();
  const bindings = { ...deps.bindings };
  for (const channel of nativeSkills) {
    const binding = bindings[channel];
    if (binding) bindings[channel] = (args, ctx) => binding(args, nativeCall.getStore()
      ? Object.freeze({ ...ctx, nativeHostInstance: deps.instanceId }) : ctx);
  }
  const route = createHostIpcRoute({
    ...deps, bindings,
    isOwnerBoundaryPending: () => Boolean(deps.isOwnerBoundaryPending?.())
      && !(nativeCall.getStore()?.settling && deps.allowOwnerDrainSettlement?.()),
    assertWritable: deps.assertWritable && (() => {
      if (!nativeCall.getStore()?.settling) deps.assertWritable?.();
    }),
  });
  return {
    ...route,
    async handle(request: Parameters<typeof route.handle>[0] & { trustedNativeClient?: boolean }) {
      const isNativeSkill = nativeSkills.has(request.channel);
      const scope = isNativeSkill && request.trustedNativeClient === true
        ? { settling: request.channel === uninstall && request.body?.args?.[0]?.phase === 'settle' }
        : undefined;
      const reply = await nativeCall.run(scope, () => route.handle(request));
      if (isNativeSkill && 'error' in reply.body && reply.body.error.code === 'OWNER_CHANGED') {
        return { status: 409, body: { ok: false, error: { code: HOST_IPC_REJECTION.ownerScopeChanged, message: 'Active account changed' } } };
      }
      return reply;
    },
  };
}
