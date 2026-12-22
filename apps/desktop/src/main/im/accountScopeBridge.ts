import type { IMHost } from '@cindy/im';

type AccountScope = NonNullable<IMHost['accountScope']>;

let delegate: AccountScope | null = null;

export function configureImAccountScope(next: AccountScope): void {
  delegate = next;
}

export const imHostAccountScope: AccountScope = {
  capture(): unknown | null {
    return delegate?.capture() ?? null;
  },

  isCurrent(token: unknown): boolean {
    return delegate?.isCurrent(token) ?? false;
  },

  run<T>(token: unknown, operation: () => Promise<T>): Promise<T> {
    if (!delegate) {
      return Promise.reject(new Error('[IM_NOT_READY] IM account scope is not configured'));
    }
    return delegate.run(token, operation);
  },
};
