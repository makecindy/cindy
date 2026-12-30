import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import type { Effort, Session } from '@cindy/maker-core';
import type { AgentInputCreateOpts } from '../../shared/agentInputQueue.js';
import { restorePluginPageSession } from '../mcp-apps/pluginPageCall.js';
import type { MakerSessionCreateOpts as CreateOpts } from './sessionRequest.js';

type SessionControlInputMeta = Pick<Session, 'agentKind' | 'workDir' | 'model'> & { sdkSessionId?: string };

export function createPluginPageColdRestorer(deps: {
  getSession(id: string): Session | undefined;
  getMeta(id: string): Promise<SessionControlInputMeta | null | undefined>;
  buildQueuedCreateOpts(sessionId: string, meta: SessionControlInputMeta, inheritTargetPlanMode: boolean): Promise<AgentInputCreateOpts>;
  withStderr(opts: CreateOpts): CreateOpts;
  reconcile(sessionId: string, co: CreateOpts): Promise<void>;
  bootstrapSession(co: CreateOpts, assertOwner: () => void): Promise<{ session: Session }>;
  assertOwner(): void;
  assertCurrent(): Promise<void>;
}) {
  return async function restorePluginPageColdSession(sessionId: string): Promise<Session> {
    return await restorePluginPageSession(sessionId, {
      getSession: deps.getSession,
      getMeta: deps.getMeta,
      buildCreateOpts: async (id, meta) => {
        const queued = await deps.buildQueuedCreateOpts(id, meta, true);
        return deps.withStderr({
          ...queued,
          id,
          effort: queued.effort as Effort | undefined,
          permissionMode: permissionModeOrAsk(queued.permissionMode),
        });
      },
      reconcile: deps.reconcile,
      bootstrap: async (opts) => (await deps.bootstrapSession({
        ...opts,
        effort: opts.effort as Effort | undefined,
        permissionMode: permissionModeOrAsk(opts.permissionMode),
      }, deps.assertOwner)).session,
      assertCurrent: async () => {
        await deps.assertCurrent();
        deps.assertOwner();
      },
    });
  };
}
