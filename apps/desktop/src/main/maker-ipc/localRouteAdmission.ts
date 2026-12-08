import type { AgentKind } from '@cindy/maker-core';
import { eq } from 'drizzle-orm';

import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { shouldApplyExclusiveProviderRerouteLive } from '../maker-host/model-route-guard-catalog.js';
import { isVerifiedSshCodexResume } from '../remote-ssh/codex-model-list.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';

export interface LocalRouteAdmissionPorts {
  ensureManagedOllamaReadyForSession: (opts: {
    providerId?: string | null;
    remoteHostId?: string | null;
    userDataDir?: string;
  }) => Promise<void>;
  getUserDataDir: () => string;
  assertModelRouteUsable: (
    agent: AgentKind,
    model: string,
    providerId: string | null,
    remoteHostId?: string | null,
  ) => Promise<string | undefined>;
  pinExclusiveSessionProvider: (
    agent: AgentKind,
    model: string,
    providerId: string | null,
  ) => Promise<string | undefined>;
}

export type LocalRouteAdmissionOpts = Pick<
  MakerSessionCreateOpts,
  'id' | 'agentKind' | 'model' | 'providerId' | 'remoteHostId' | 'resumeSessionId'
>;

export function createLocalRouteAdmission(
  ports: LocalRouteAdmissionPorts,
): (o: LocalRouteAdmissionOpts) => Promise<void> {
  const { ensureManagedOllamaReadyForSession, getUserDataDir, assertModelRouteUsable, pinExclusiveSessionProvider } = ports;
  return async (o: LocalRouteAdmissionOpts): Promise<void> => {
    if (o.agentKind === 'acp') return;
    await ensureManagedOllamaReadyForSession({
      providerId: o.providerId,
      remoteHostId: o.remoteHostId ?? null,
      userDataDir: getUserDataDir(),
    });
    if (typeof o.model === 'string' && o.model) {
      let verifiedResume = false;
      if (o.resumeSessionId && typeof o.id === 'string' && o.id) {
        try {
          const [row] = await getDbClient()
            .drizzle.select({ model: sessions.model, providerId: sessions.providerId,
              remoteHostId: sessions.remoteHostId, sdkSessionId: sessions.sdkSessionId, agentKind: sessions.agentKind })
            .from(sessions)
            .where(eq(sessions.id, o.id))
            .limit(1);
          verifiedResume =
            !!row && row.model === o.model && (row.providerId ?? null) === (o.providerId ?? null);
          if (o.agentKind === 'codex' && o.remoteHostId) {
            verifiedResume = isVerifiedSshCodexResume(o, row ? { ...row, agentKind: dbToMakerAgentKind(row.agentKind) } : undefined);
          }
        } catch {
          verifiedResume = false;
        }
      }
      if (!verifiedResume) {
        const reroute = await assertModelRouteUsable(o.agentKind, o.model, o.providerId ?? null, o.remoteHostId);
        if (reroute && shouldApplyExclusiveProviderRerouteLive(o.providerId)) {
          o.providerId = reroute;
        }
      } else if (!(o.agentKind === 'codex' && o.remoteHostId) && shouldApplyExclusiveProviderRerouteLive(o.providerId)) {
        const pin = await pinExclusiveSessionProvider(o.agentKind, o.model, o.providerId ?? null);
        if (pin) o.providerId = pin;
      }
    }
  };
}
