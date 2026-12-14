import { ServerApiError } from "../serverApiClient.js";
import type { AuthRecoveryRequest } from "./auth-recovery.js";

export interface InstanceLoginRecoveryDependencies {
  loginRecovered(requestId: string, refreshToken: string): boolean;
  recoverLogin(input: AuthRecoveryRequest, registrationLost: boolean): Promise<void>;
  registrationLost(): boolean;
  rejoin(): Promise<unknown>;
  reconnect(): void;
  warn(code: string): void;
}

function failureCode(error: unknown): string {
  if (error instanceof ServerApiError) return `HTTP_${error.statusCode}`;
  return error instanceof Error && /^[A-Z_]{3,64}$/.test(error.message) ? error.message : "UNKNOWN";
}

export function instanceLoginRecoveryHandlers(dependencies: InstanceLoginRecoveryDependencies) {
  const rejoin = async () => {
    try {
      await dependencies.rejoin();
    } catch (error) {
      dependencies.warn(failureCode(error));
      dependencies.reconnect();
    }
  };
  return {
    async recover(input: AuthRecoveryRequest): Promise<void> {
      const registrationLost = dependencies.registrationLost();
      if (!dependencies.loginRecovered(input.requestId, input.refreshToken))
        await dependencies.recoverLogin(input, registrationLost);
      if (registrationLost) await rejoin();
    },
    recovered(input: AuthRecoveryRequest): boolean {
      return dependencies.loginRecovered(input.requestId, input.refreshToken) && !dependencies.registrationLost();
    },
  };
}
