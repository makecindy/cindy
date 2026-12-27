import type {
  HostSubscriptionAccountFactsSource, SubscriptionAccountChange, SubscriptionAccountFactsOwner,
} from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';

export const FAKE_ACCOUNT_FACTS_NOTES = {
  role: '测试用的账号事实工厂：facts 由用例给，记下属主装配交来的 owner、凭据失败（带调用方给的原属主）、订阅数和关闭次数，emit 模拟 D3 的 onAccountChange 通知。',
} as const;

export function fakeAccountFacts(facts: HostSubscriptionAccountFactsSource['facts']) {
  const listeners = new Set<(change: SubscriptionAccountChange) => void>();
  const record = { owners: [] as SubscriptionAccountFactsOwner[], rejected: [] as Parameters<HostSubscriptionAccountFactsSource['rejectCredential']>[], built: [] as HostSubscriptionAccountFactsSource[], closed: 0, listeners };
  const factory = (owner: SubscriptionAccountFactsOwner): HostSubscriptionAccountFactsSource => {
    record.owners.push(owner);
    const source: HostSubscriptionAccountFactsSource = {
      facts,
      known: () => null,
      invalidate: () => {},
      rejectCredential: (...args) => { record.rejected.push(args); },
      onAccountChange(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      close() { record.closed++; },
    };
    record.built.push(source);
    return source;
  };
  const emit = (change: SubscriptionAccountChange) => { for (const listener of [...listeners]) listener(change); };
  return { factory, record, emit };
}
