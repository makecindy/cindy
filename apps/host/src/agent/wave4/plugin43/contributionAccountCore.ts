import type { DbClient } from '../../../../../desktop/src/main/localDb/client/DbClient.js';

type HelperSurface = 'bot' | 'bot-main' | 'default' | 'restricted';

export interface ContributionAccountDatabase {
  readonly client: Pick<DbClient, 'queryOne'>;
}

export interface ContributionAccountPorts {
  boundaryPending(): boolean;
  session(sessionId: string): { readonly instanceId?: string } | undefined;
  accountScoped(sessionId: string): boolean;
  database(): ContributionAccountDatabase | null;
  helperSurface(client: ContributionAccountDatabase['client'], sessionId: string): Promise<HelperSurface>;
}

export type ContributionAccountCheck = (acceptedOperation?: boolean) => Promise<boolean>;

export function captureContributionAccount(
  ports: ContributionAccountPorts | undefined,
  sessionId: string,
  sessionInstanceId: string,
): ContributionAccountCheck | undefined {
  if (!ports || !sessionInstanceId) return undefined;
  const session = ports.session(sessionId);
  if (!session || session.instanceId !== sessionInstanceId) return undefined;
  const acceptedInput = ports.accountScoped(sessionId);
  const current = (acceptedOperation: boolean) => !ports.boundaryPending() && ports.session(sessionId) === session
    && (acceptedOperation ? acceptedInput : ports.accountScoped(sessionId));
  return async (acceptedOperation = false) => {
    if (!current(acceptedOperation)) return false;
    const database = ports.database();
    if (!database) return false;
    const surface = await ports.helperSurface(database.client, sessionId);
    return surface !== 'restricted' && database === ports.database() && current(acceptedOperation);
  };
}
