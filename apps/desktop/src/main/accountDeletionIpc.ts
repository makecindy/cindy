import {
  AuthApiError,
  type AccountDeletionAvailability,
  type AccountDeletionStatus,
} from '@cindy/auth-client';

import {
  parseDesktopAccountDeletionConfirmInput,
  type DesktopAccountDeletionAvailabilityResult,
  type DesktopAccountDeletionChallenge,
  type DesktopAccountDeletionChallengeResult,
  type DesktopAccountDeletionConfirmResult,
  type DesktopAccountDeletionStatusResult,
} from '../shared/authIpc';

export interface AccountDeletionIpcDeps {
  getAvailability(): Promise<AccountDeletionAvailability>;
  requestChallenge(): Promise<DesktopAccountDeletionChallenge>;
  confirm(input: { challengeId: string; code: string }): Promise<AccountDeletionStatus>;
  getStatus(): Promise<AccountDeletionStatus | null>;
  clearReceipt(): void;
  consumeRestoredNotice(): boolean;
  isConfirmedLocalSessionCurrent(): boolean;
  clearLocalSession(): Promise<boolean>;
  logWarn(message: string, error?: unknown): void;
}

export interface AccountDeletionIpcHandlers {
  getAvailability(): Promise<DesktopAccountDeletionAvailabilityResult>;
  requestChallenge(): Promise<DesktopAccountDeletionChallengeResult>;
  confirm(rawInput: unknown): Promise<DesktopAccountDeletionConfirmResult>;
  getStatus(): Promise<DesktopAccountDeletionStatusResult>;
  clearReceipt(): void;
  consumeRestoredNotice(): boolean;
}

function failureCode(error: unknown): string {
  return error instanceof AuthApiError ? error.code : 'AUTH_REQUEST_FAILED';
}

export function createAccountDeletionIpcHandlers(
  deps: AccountDeletionIpcDeps,
): AccountDeletionIpcHandlers {
  let challengeInFlight: Promise<DesktopAccountDeletionChallengeResult> | null = null;
  let confirmInFlight: Promise<DesktopAccountDeletionConfirmResult> | null = null;

  return {
    async getAvailability() {
      try {
        return { success: true, value: await deps.getAvailability() };
      } catch (error) {
        return { success: false, code: failureCode(error) };
      }
    },

    async requestChallenge() {
      if (challengeInFlight) return challengeInFlight;
      const operation = (async (): Promise<DesktopAccountDeletionChallengeResult> => {
        try {
          return { success: true, value: await deps.requestChallenge() };
        } catch (error) {
          return { success: false, code: failureCode(error) };
        }
      })();
      challengeInFlight = operation;
      try {
        return await operation;
      } finally {
        if (challengeInFlight === operation) challengeInFlight = null;
      }
    },

    async confirm(rawInput) {
      const input = parseDesktopAccountDeletionConfirmInput(rawInput);
      if (!input) return { success: false, code: 'INVALID_PARAMS' };
      if (confirmInFlight) return confirmInFlight;

      const operation = (async (): Promise<DesktopAccountDeletionConfirmResult> => {
        let status: AccountDeletionStatus;
        try {
          status = await deps.confirm(input);
        } catch (error) {
          return { success: false, code: failureCode(error) };
        }

        if (!deps.isConfirmedLocalSessionCurrent()) {
          deps.logWarn(
            'account deletion confirmed after local auth identity changed; skip teardown',
          );
          return { success: true, value: status };
        }

        try {
          if (!(await deps.clearLocalSession())) {
            deps.logWarn('local auth identity changed during account deletion teardown; skip clear');
          }
        } catch (error) {
          deps.logWarn(
            'account boundary cleanup after deletion is incomplete; local auth remains fail closed',
            error,
          );
          return { success: true, value: status };
        }
        return { success: true, value: status };
      })();

      confirmInFlight = operation;
      try {
        return await operation;
      } finally {
        if (confirmInFlight === operation) confirmInFlight = null;
      }
    },

    async getStatus() {
      try {
        return { success: true, value: await deps.getStatus() };
      } catch (error) {
        return { success: false, code: failureCode(error) };
      }
    },

    clearReceipt() {
      deps.clearReceipt();
    },

    consumeRestoredNotice() {
      return deps.consumeRestoredNotice();
    },
  };
}
