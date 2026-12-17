import { accountProviderId, pinnedOwnAccount, resolveSubscriptionPoolProvider, type SubscriptionPoolProviderRef } from './placement.js';
import { readAccountBinding, readPool } from './store.js';

export function bindingNeedsHandoff(
  target: SubscriptionPoolProviderRef,
  binding: NonNullable<ReturnType<typeof readAccountBinding>>,
  codex: boolean,
): boolean {
  return target.providerId !== (binding.via ?? target.kind)
    && accountProviderId(target.kind, binding.accountId) !== target.providerId
    && !(codex && target.kind === 'openai' && !target.apiKey && pinnedOwnAccount(target) === binding.accountId);
}

export function captureCodexSubscriptionSwitch(sessionId: string, threadId: string, providerId: string) {
  const read = () => {
    const target = resolveSubscriptionPoolProvider(providerId);
    if (target?.kind !== 'openai' || target.apiKey || !readPool('openai')) return;
    const task = readAccountBinding(`task:${sessionId}`, 'openai');
    const native = readAccountBinding(`native:${threadId}`, 'openai');
    const binding = task ?? native;
    if (!binding) return;
    return {
      task: task?.accountId, native: native?.accountId,
      handoff: bindingNeedsHandoff(target, binding, true),
    };
  };
  const before = read();
  if (!before) return;
  return {
    inconsistent: !!before.task && !!before.native && before.task !== before.native,
    handoff: before.handoff,
    assertCurrent() {
      const after = read();
      if (!after || before.task !== after.task || before.native !== after.native || before.handoff !== after.handoff)
        throw new Error('The task subscription account changed');
    },
  };
}
