import { getAccountActions } from '@/contexts/accountActions';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export class AppActionError extends Error {
  constructor(readonly code: string, message?: string) { super(message ?? code); }
}

export function unavailable(message?: string): never {
  throw new AppActionError('NOT_AVAILABLE', message ?? '这台电脑或当前状态不支持这项操作。');
}

export function requireApplied(applied: boolean): void {
  if (!applied) throw new AppActionError('NOT_APPLIED', '设置没有生效。');
}

export const isSignedIn = () => getAccountActions()?.mode === 'cloud';

export function requireAccount(): void {
  if (!isSignedIn()) throw new AppActionError('AUTH_REQUIRED', '请先登录 Cindy。');
}

export function pinAccount(): () => void {
  const owner = getDataOwnerGeneration();
  return () => {
    if (!isDataOwnerGenerationCurrent(owner)) throw new AppActionError('OWNER_CHANGED', '账号已切换，没有修改。');
  };
}

const running = new Set<{ owner: DataOwnerGeneration }>();

export function trackRun(): () => void {
  const entry = { owner: getDataOwnerGeneration() };
  running.add(entry);
  return () => { running.delete(entry); };
}

export function assertAccountCurrent(): void {
  for (const { owner } of running)
    if (!isDataOwnerGenerationCurrent(owner)) throw new AppActionError('OWNER_CHANGED', '账号刚刚切换，这次操作没有继续；请重新读取当前状态后再试。');
}

function checked<T>(value: T): T {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  return new Proxy(value as object, {
    get(target, key) {
      assertAccountCurrent();
      return checked(Reflect.get(target, key, target));
    },
    apply(target, thisArg, args) {
      assertAccountCurrent();
      return Reflect.apply(target as (...inner: unknown[]) => unknown, thisArg, args);
    },
  }) as T;
}

export const electron = (): typeof window.electronAPI => {
  assertAccountCurrent();
  return checked(window.electronAPI);
};

export const guarded = <A extends unknown[], R>(write: (...args: A) => R) => (...args: A): R => {
  assertAccountCurrent();
  return write(...args);
};
