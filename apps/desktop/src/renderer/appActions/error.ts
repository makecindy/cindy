import { getAccountActions } from '@/contexts/accountActions';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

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
    if (!isDataOwnerGenerationCurrent(owner)) throw new AppActionError('OWNER_CHANGED', '账号已切换，这次操作已中止；之前的步骤可能已经生效，请重新读取当前状态确认。');
  };
}
