import type { AuthState, DesktopAccountSwitcherSnapshot, User } from '@/lib/authService';
import type { SharedExecutionConfirmation } from '../../shared/authIpc';

export interface AccountActions {
  mode: AuthState['mode'];
  user: User | null;
  listAccounts(): Promise<DesktopAccountSwitcherSnapshot>;
  logout(options?: SharedExecutionConfirmation): Promise<void>;
  switchAccount(accountKey: string, options?: SharedExecutionConfirmation & { interruptConfirmed?: boolean }): Promise<void>;
}

let current: AccountActions | null = null;

export function registerAccountActions(actions: AccountActions): () => void {
  current = actions;
  return () => {
    if (current === actions) current = null;
  };
}

export function getAccountActions(): AccountActions | null {
  return current;
}
