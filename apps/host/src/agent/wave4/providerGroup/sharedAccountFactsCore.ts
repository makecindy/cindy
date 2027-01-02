import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type {
  HostSubscriptionAccountFactsSource,
  SubscriptionAccountChange,
  SubscriptionAccountFactsOwner,
} from './subscriptionAccountFactsCore.js';

export type SharedSubscriptionAccountFacts = Pick<
  HostSubscriptionAccountFactsSource,
  'facts' | 'known' | 'onAccountChange'
> & Partial<Pick<HostSubscriptionAccountFactsSource, 'credentialOf' | 'rejectCredential'>>;

export interface SharedSubscriptionAccountFactsOptions {
  subscribeHold?(listener: () => void): () => void;
}

function unavailableFacts(): never {
  throwIpcError('PRECONDITION_FAILED', 'Subscription account facts are unavailable');
}

export function createSharedSubscriptionAccountFacts(
  source: () => SharedSubscriptionAccountFacts | null | undefined,
  owner: SubscriptionAccountFactsOwner,
  options?: SharedSubscriptionAccountFactsOptions,
): HostSubscriptionAccountFactsSource {
  const listeners = new Set<(change: SubscriptionAccountChange) => void>();
  let closed = false;
  let bound: SharedSubscriptionAccountFacts | null = null;
  let upstreamOff: (() => void) | null = null;
  let holdOff: (() => void) | null = null;

  const detachUpstream = () => {
    const off = upstreamOff;
    upstreamOff = null;
    bound = null;
    off?.();
  };

  const emit = (change: SubscriptionAccountChange) => {
    for (const listener of [...listeners]) {
      try {
        listener(change);
      } catch {
      }
    }
  };

  const dispatch = (change: SubscriptionAccountChange) => {
    if (closed) return;
    if (owner.held()) {
      detachUpstream();
      return;
    }
    emit(change);
  };

  const sync = (): SharedSubscriptionAccountFacts | null => {
    if (closed || owner.held()) {
      detachUpstream();
      return null;
    }
    const current = source() ?? null;
    if (listeners.size === 0 || !current) {
      detachUpstream();
      return current;
    }
    if (current !== bound) {
      detachUpstream();
      upstreamOff = current.onAccountChange(dispatch);
      bound = current;
    }
    return current;
  };

  if (options?.subscribeHold) {
    holdOff = options.subscribeHold(() => {
      sync();
    });
  }

  return {
    async facts(provider, accountId, check, options) {
      check();
      const current = sync();
      if (closed || owner.held() || !current) unavailableFacts();
      const startOwner = owner.owner();
      const startHold = owner.holdGeneration();
      const guarded = () => {
        check();
        if (closed || owner.held() || owner.owner() !== startOwner || owner.holdGeneration() !== startHold) {
          if (closed || owner.held()) detachUpstream();
          unavailableFacts();
        }
        if ((source() ?? null) !== current) unavailableFacts();
      };
      guarded();
      const result = await current.facts(provider, accountId, guarded, options);
      guarded();
      return result;
    },
    known(provider, accountId) {
      const current = sync();
      if (closed || owner.held() || !current) return null;
      return current.known(provider, accountId);
    },
    credentialOf(provider, accountId) {
      const current = sync();
      if (closed || owner.held() || !current) return undefined;
      return current.credentialOf?.(provider, accountId);
    },
    invalidate(provider, accountId, reason) {
      if (closed || owner.held()) {
        detachUpstream();
        return;
      }
      sync();
      emit({ provider, accountId, reason });
    },
    rejectCredential(provider, accountId, failure) {
      if (closed || owner.held()) {
        detachUpstream();
        return;
      }
      if (failure.owner !== owner.owner()) return;
      const current = sync();
      if (!current) return;
      current.rejectCredential?.(provider, accountId, failure);
    },
    onAccountChange(listener) {
      if (closed) return () => {};
      listeners.add(listener);
      sync();
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
        if (listeners.size === 0) detachUpstream();
      };
    },
    close() {
      if (closed) return;
      closed = true;
      const offHold = holdOff;
      holdOff = null;
      listeners.clear();
      try {
        offHold?.();
      } finally {
        detachUpstream();
      }
    },
  };
}
