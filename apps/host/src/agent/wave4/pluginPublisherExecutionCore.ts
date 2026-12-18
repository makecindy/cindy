import { z } from 'zod';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { PLUGIN_PUBLISHER_PROGRESS_CHANNEL, type PublisherRequester } from '../../../../desktop/src/main/plugin-publisher/publisherRuntimeCore.js';
import type { PluginPublisherProgress } from '../../../../desktop/src/main/plugin-publisher/types.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { visibilityAudienceSchema } from '../../../../desktop/src/shared/pluginAuthor.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { captureContributionScope } from './pluginContributionScopeCore.js';
import type { HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import type { HostPluginContribPorts, HostPluginContribRuntime } from './pluginContribRuntime.js';
import { createPluginTransferRoutes, createRequestScopedDocumentCapture, type PluginTransferReader } from './plugin43/transfers.js';

type TransferRoutes = ReturnType<typeof createPluginTransferRoutes>;
type ExecutionLease = AdmissionLease & { assertDeliveryCurrent(): void };
type ScopeGrant = RequestDocumentScope & {
  assertBeforeCommit(): void;
  document: { assertCurrent(): void };
};

export const PLUGIN_PUBLISHER_EXECUTION_CHANNELS = [
  'plugin-publisher:start-installed',
  'plugin-publisher:resolve-confirm',
] as const;

const PUBLISHER_CHANNEL_SET = new Set<string>(PLUGIN_PUBLISHER_EXECUTION_CHANNELS);

export function isPluginPublisherExecutionChannel(name: string): boolean {
  return PUBLISHER_CHANNEL_SET.has(name);
}

const idSchema = z.string().min(1).max(256);
const startInstalledSchema = z.object({
  instanceId: idSchema,
  expected: z.object({
    directory: z.string().min(1).max(4096),
    approvalToken: idSchema,
  }).strict().optional(),
}).strict();

const resolveConfirmSchema = z.object({
  requestId: z.string().min(1).max(128),
  confirmed: z.boolean(),
  visibilityAudience: visibilityAudienceSchema.optional(),
}).strict();

interface PendingPublisherConfirm {
  readonly registration: DocumentRegistration;
  readonly sendDismiss: ((requestId: string) => void) | null;
  readonly transferScope: ReturnType<typeof captureContributionScope>;
  readonly cleanup: () => void;
}

export interface PluginPublisherTransferSource {
  onTransfers(transfers: PluginTransferReader | null): void;
}

export interface PluginPublisherExecutionPorts {
  runtime(): HostPluginContribRuntime;
  pluginSource(): Pick<HostPluginContribPorts, 'session' | 'ownerScopeKey'>;
  authority: HostTaskWriteAdmissionDeps;
  lease: ExecutionLease;
  admission(): ExecutionLease | null;
  captureDocument(req: HostIpcHandlerContext, lease: { assertCurrent(): void }): RequestDocumentScope | null;
  life: AbortSignal;
  source?: PluginPublisherTransferSource;
  requester(grant: ScopeGrant, req: HostIpcHandlerContext): PublisherRequester;
  sendWindow(registration: DocumentRegistration, channel: string, payload: unknown): boolean;
  captureDismiss?(registration: DocumentRegistration): ((requestId: string) => void) | null;
}

function isTransferScopeCurrent(scope: ReturnType<typeof captureContributionScope>): boolean {
  try {
    scope.assertCurrent();
    return true;
  } catch {
    return false;
  }
}

export function createPluginPublisherExecutionCore(ports: PluginPublisherExecutionPorts) {
  const pendingConfirms = new Map<string, PendingPublisherConfirm>();
  let retired = false;
  const scoped = createRequestScopedDocumentCapture(ports.captureDocument);
  const routes = createPluginTransferRoutes({
    authority: ports.authority,
    admission: () => (retired || ports.life.aborted ? null : ports.admission()),
    runtime: () => (retired || ports.life.aborted ? null : ports.runtime()),
    session: () => ports.pluginSource().session(),
    ownerScopeKey: () => ports.pluginSource().ownerScopeKey(),
    captureDocument: scoped.captureDocument,
    send: (registration, method, status, current) => current() && ports.sendWindow(registration, method, status),
    methods: ['plugin.publisherStatus'],
  });
  ports.source?.onTransfers(routes);

  function dismissConfirm(requestId: string, entry: PendingPublisherConfirm): void {
    pendingConfirms.delete(requestId);
    entry.cleanup();
    if (!entry.registration.signal.aborted && entry.sendDismiss) {
      try {
        entry.sendDismiss(requestId);
      } catch {}
    }
  }

  async function startInstalled(req: HostIpcHandlerContext, grant: ScopeGrant, raw: unknown) {
    if (retired || ports.life.aborted) {
      throwIpcError('PRECONDITION_FAILED', 'Original plugin publisher executor unavailable');
    }
    const parsed = startInstalledSchema.safeParse(raw);
    if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid publish request');
    const lifetime = getHostDocumentLifetime(req);
    const transferScope = captureContributionScope(req, grant, lifetime, ports.authority, ports.lease);
    const baseSender = ports.requester(grant, req);
    const sendDismiss = ports.captureDismiss?.(grant.registration) ?? ((requestId: string) => {
      if (baseSender.isLive()) baseSender.send('plugin-publisher:confirm', { dismissed: requestId });
    });
    const wrappedSender: PublisherRequester = {
      id: baseSender.id,
      isLive: () => !retired && !ports.life.aborted && baseSender.isLive(),
      documentToken: () => baseSender.documentToken(),
      watchGone(cancel) {
        const signal = AbortSignal.any([ports.life, lifetime, grant.registration.signal]);
        if (signal.aborted) {
          cancel();
          return;
        }
        signal.addEventListener('abort', cancel, { once: true });
        baseSender.watchGone(cancel);
      },
      send(channel, payload) {
        if (retired || ports.life.aborted) {
          throwIpcError('PRECONDITION_FAILED', 'Original plugin publisher executor unavailable');
        }
        transferScope.assertCurrent();
        baseSender.send(channel, payload);
        if (channel === 'plugin-publisher:confirm' && payload && typeof payload === 'object' && 'requestId' in payload) {
          const requestId = (payload as { requestId?: unknown }).requestId;
          if (typeof requestId === 'string' && requestId.length > 0) {
            const abortSignal = AbortSignal.any([ports.life, lifetime, grant.registration.signal]);
            const onAbort = () => {
              const entry = pendingConfirms.get(requestId);
              if (entry) dismissConfirm(requestId, entry);
            };
            abortSignal.addEventListener('abort', onAbort, { once: true });
            pendingConfirms.set(requestId, {
              registration: grant.registration,
              sendDismiss,
              transferScope,
              cleanup: () => abortSignal.removeEventListener('abort', onAbort),
            });
          }
        }
      },
    };
    const deliverProgress = (progress: PluginPublisherProgress) => {
      if (retired || ports.life.aborted || !isTransferScopeCurrent(transferScope) || !baseSender.isLive()) return;
      try {
        baseSender.send(PLUGIN_PUBLISHER_PROGRESS_CHANNEL, structuredClone(progress));
      } catch {}
    };
    return scoped.withRequestScope(req, grant, async () => {
      const captured = routes.capture(req);
      const { publisher, contributions } = ports.runtime();
      let started: Awaited<ReturnType<typeof publisher.startInstalledPluginPublish>>;
      try {
        started = await publisher.startInstalledPluginPublish(
          parsed.data.instanceId,
          parsed.data.expected,
          wrappedSender,
          transferScope,
          deliverProgress,
        );
      } catch (error) {
        return contributions.mapContributionError(error);
      }
      captured.host('plugin.publisherStatus', started.transferId);
      return started;
    });
  }

  async function resolveConfirm(req: HostIpcHandlerContext, grant: ScopeGrant, raw: unknown) {
    if (retired || ports.life.aborted) {
      throwIpcError('PRECONDITION_FAILED', 'Original plugin publisher executor unavailable');
    }
    const parsed = resolveConfirmSchema.safeParse(raw);
    if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid publish confirmation request');
    const sender = ports.requester(grant, req);
    const { publisher } = ports.runtime();
    publisher.trackPublisherConfirmRequester(sender);
    grant.assertBeforeCommit();
    const pending = pendingConfirms.get(parsed.data.requestId);
    if (pending) {
      if (pending.registration !== grant.registration) {
        return { handled: false };
      }
      if (!isTransferScopeCurrent(pending.transferScope)) {
        dismissConfirm(parsed.data.requestId, pending);
        publisher.confirmBridge.resolve(sender.id, parsed.data.requestId, false);
        return { handled: false };
      }
      pendingConfirms.delete(parsed.data.requestId);
      pending.cleanup();
    }
    return {
      handled: publisher.confirmBridge.resolve(
        sender.id,
        parsed.data.requestId,
        parsed.data.confirmed,
        parsed.data.visibilityAudience,
      ),
    };
  }

  return {
    bind(name: string, req: HostIpcHandlerContext, grant: ScopeGrant): ((payload: unknown) => Promise<unknown>) | null {
      switch (name) {
        case 'plugin-publisher:start-installed':
          return payload => startInstalled(req, grant, payload);
        case 'plugin-publisher:resolve-confirm':
          return payload => resolveConfirm(req, grant, payload);
        default:
          return null;
      }
    },
    transfers: (): TransferRoutes | null => (retired ? null : routes),
    retire(): void {
      if (retired) return;
      retired = true;
      for (const [requestId, entry] of [...pendingConfirms]) {
        dismissConfirm(requestId, entry);
      }
      routes.dispose();
      ports.source?.onTransfers(null);
    },
  };
}
