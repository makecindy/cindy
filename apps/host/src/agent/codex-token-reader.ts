import type { AuthAdapter } from '@cindy/maker-core';

import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';

export interface HostCodexAuthTokenReaderPorts {
  codexAuthAdapter: Pick<AuthAdapter, 'getState'>;
  readOneShotCreds(providerId?: string): { accessToken: string; accountId: string } | null;
  isCodexAgentCurrent(): boolean;
  readAuthRealm(): string | null;
}

export function createHostCodexAuthTokenReader(ports: HostCodexAuthTokenReaderPorts) {
  const { codexAuthAdapter, readOneShotCreds, isCodexAgentCurrent, readAuthRealm } = ports;
  return (providerId?: string) => {
    const owner = getActiveAppSession();
    const authRealm = readAuthRealm();
    const assertOwner = () => {
      const current = getActiveAppSession();
      if (isAppSessionBoundaryPending() || !isCodexAgentCurrent() ||
          readAuthRealm() !== authRealm ||
          current.mode !== owner.mode || current.dataOwnerId !== owner.dataOwnerId) {
        throw new Error('Codex authentication owner changed');
      }
    };
    return async () => {
      assertOwner();
      const ownerScope = activeOwnerScopeKey();
      const state = await codexAuthAdapter.getState({ credentialMode: 'oauth-bearer', providerId });
      assertOwner();
      if (activeOwnerScopeKey() !== ownerScope) throw new Error('Codex authentication owner changed');
      const credentials = state.authenticated ? readOneShotCreds(providerId) : null;
      if (!credentials) throw new Error('Codex account credentials are unavailable');
      return { accessToken: credentials.accessToken, chatgptAccountId: credentials.accountId };
    };
  };
}
