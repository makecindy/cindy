import type { createLogger } from '../../../../desktop/src/main/logger.js';
import type { User as AccountUser } from '../../../../desktop/src/shared/authUser.js';
import type { createInputQueue } from '../../agent/input-queue.mjs';
import type { createProviderCatalog } from '../../agent/providers.mjs';
import type { createHostAgentGraph } from '../../agent/runtime.js';
import type { createEventHub } from '../../events.mjs';
import type { createHostMessageStore } from '../../message-store.js';
import type { createHostServerApi } from '../../server-api.js';
import type { createHostSshRuntime } from '../../ssh/runtime.js';
import type { HostAssemblySources } from '../context.js';

export interface SharedWiringServices {
  readonly account: { authenticated: boolean; realm: string | null };
  readonly accountUser: AccountUser | null;
  readonly agentGraph: ReturnType<typeof createHostAgentGraph> | null;
  readonly currentGateway: NonNullable<HostAssemblySources['learn']>['readGateway'];
  readonly eventHub: ReturnType<typeof createEventHub>;
  readonly hostLog: ReturnType<typeof createLogger>;
  readonly hostSsh: ReturnType<typeof createHostSshRuntime> | null;
  readonly inputQueue: ReturnType<typeof createInputQueue>;
  readonly insertSessionMessage: ReturnType<typeof createHostMessageStore>;
  readonly listProviders: ReturnType<typeof createProviderCatalog>;
  readonly profileDir: string;
  readonly runtime: HostAssemblySources['runtime'] & { readonly state: string };
  readonly serverApi: ReturnType<typeof createHostServerApi>;
  readonly taskWriteAdmission: HostAssemblySources['localDbAdmission'];
}
