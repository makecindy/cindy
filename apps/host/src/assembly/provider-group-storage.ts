import { AsyncLocalStorage } from 'node:async_hooks';
import { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.js';
import { createProviderGroupBindings } from '../../../desktop/src/main/provider-group/bindings.js';
import { acquireSubscriptionWriter, runInHostSubscriptionWriter } from '../../../desktop/src/main/subscription-accounts/quotaWriterCore.js';

type Mutation = Parameters<typeof createProviderGroupStore>[0]['withAvailabilityPolicyMutation'];

export interface HostGroupWriterPolicy {
  check(): void;
  withAvailabilityPolicyMutation: Mutation;
}

type Held = { active: HostGroupWriterPolicy; assertCurrent(): void; done: boolean };

export const HOST_GROUP_STORAGE_NOTES = {
  inherited: '计时器和后续回调会带上创建时的异步上下文；写权段结束后这份上下文标为 done，之后从里面发起的写入按普通写入排队重新取写权，不会去嵌套一个已经释放的写者。',
} as const;

function refused(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] Host cannot change provider groups');
}

export function createHostGroupStorage(policy: () => HostGroupWriterPolicy | null) {
  const inside = new AsyncLocalStorage<Held>();
  let tail: Promise<unknown> = Promise.resolve();
  async function locked<T>(active: HostGroupWriterPolicy, task: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    const current = () => {
      if (policy() !== active) refused();
      active.check();
    };
    current();
    const writer = await acquireSubscriptionWriter('host', current);
    const held: Held = { active, assertCurrent: writer.assertCurrent, done: false };
    try {
      writer.assertCurrent();
      const result = await inside.run(held,
        () => runInHostSubscriptionWriter(writer.assertCurrent, () => task(writer.assertCurrent)));
      writer.assertCurrent();
      return result;
    } finally {
      held.done = true;
      await writer.releaseAndDrain();
    }
  }
  function open(): Held | undefined {
    const store = inside.getStore();
    return store && !store.done ? store : undefined;
  }
  function exclusive<T>(active: HostGroupWriterPolicy, task: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    const outer = open();
    if (outer) {
      if (outer.active !== active) refused();
      outer.assertCurrent();
      return task(outer.assertCurrent);
    }
    const run = tail.then(() => locked(active, task));
    tail = run.catch(() => {});
    return run;
  }
  function guarded<A extends unknown[], R>(write: (...args: A) => Promise<R>) {
    return async (...args: A): Promise<R> => {
      const active = policy();
      if (!active) {
        if (open()) refused();
        return write(...args);
      }
      return exclusive(active, async assertCurrent => {
        const result = await write(...args);
        assertCurrent();
        return result;
      });
    };
  }
  const withAvailabilityPolicyMutation: Mutation = async (providerId, task) => {
    const active = policy() ?? refused();
    return exclusive(active, assertCurrent => active.withAvailabilityPolicyMutation(providerId, async () => {
      assertCurrent();
      const result = await task();
      assertCurrent();
      return result;
    }));
  };
  const handles = new WeakMap<HostGroupWriterPolicy, { assertCurrent(): void; assertDeliveryCurrent(): void }>();
  function writer() {
    const active = policy();
    if (!active) return null;
    let handle = handles.get(active);
    if (!handle) {
      const assertCurrent = () => {
        if (policy() !== active) refused();
        active.check();
      };
      handle = { assertCurrent, assertDeliveryCurrent: assertCurrent };
      handles.set(active, handle);
    }
    return handle;
  }
  async function withWriter<T>(task: () => Promise<T>): Promise<T> {
    return exclusive(policy() ?? refused(), async assertCurrent => {
      const result = await task();
      assertCurrent();
      return result;
    });
  }
  const store = createProviderGroupStore({ withAvailabilityPolicyMutation });
  const groups = {
    ...store,
    completeProviderGroupBindingCleanup: guarded(store.completeProviderGroupBindingCleanup),
    completeProviderGroupReshareCleanup: guarded(store.completeProviderGroupReshareCleanup),
  };
  const raw = createProviderGroupBindings(groups);
  const bindings = {
    ...raw,
    writeProviderGroupBinding: guarded(raw.writeProviderGroupBinding),
    markProviderGroupReleased: guarded(raw.markProviderGroupReleased),
    pruneProviderGroupBindings: guarded(raw.pruneProviderGroupBindings),
  };
  return { groups, bindings, writer, withWriter, withAvailabilityPolicyMutation };
}
