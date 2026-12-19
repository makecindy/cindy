import { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.js';
import { createProviderGroupBindings } from '../../../desktop/src/main/provider-group/bindings.js';
import { acquireSubscriptionWriter } from '../../../desktop/src/main/subscription-accounts/quotaWriterCore.js';

type Mutation = Parameters<typeof createProviderGroupStore>[0]['withAvailabilityPolicyMutation'];

export interface HostGroupWriterPolicy {
  check(): void;
  withAvailabilityPolicyMutation: Mutation;
}

function refused(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] Host cannot change provider groups');
}

export function createHostGroupStorage(policy: () => HostGroupWriterPolicy | null) {
  let tail: Promise<unknown> = Promise.resolve();
  async function write<T>(active: HostGroupWriterPolicy, providerId: string | undefined, task: () => Promise<T>): Promise<T> {
    const current = () => {
      if (policy() !== active) refused();
      active.check();
    };
    current();
    const writer = await acquireSubscriptionWriter('host', current);
    try {
      return await active.withAvailabilityPolicyMutation(providerId, async () => {
        writer.assertCurrent();
        const result = await task();
        writer.assertCurrent();
        return result;
      });
    } finally {
      await writer.releaseAndDrain();
    }
  }
  const withAvailabilityPolicyMutation: Mutation = async (providerId, task) => {
    const active = policy() ?? refused();
    const run = tail.then(() => write(active, providerId, task));
    tail = run.catch(() => {});
    return run;
  };
  const groups = createProviderGroupStore({ withAvailabilityPolicyMutation });
  return { groups, bindings: createProviderGroupBindings(groups) };
}
