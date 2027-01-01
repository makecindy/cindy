import { getAccountActions } from '@/contexts/accountActions';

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
