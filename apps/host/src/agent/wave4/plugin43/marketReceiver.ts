import { realpathSync } from 'node:fs';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { isLocalPluginSnapshotId, parseLocalPluginShareSnapshot } from '@cindy/plugin-protocol';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import type { GhostInstallConsentPrompt } from '../../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import type { createHostPluginLifecycle } from '../../../assembly/plugin-lifecycle-stage5.js';
import type { RequestDocumentScope } from '../../../assembly/request-document.js';
import { hostOutbound } from '../../../outbound.mjs';
import type { createHostServerApi } from '../../../server-api.js';

type Origin = RequestDocumentScope & {
  assertBeforeCommit(): void;
  assertDeliveryCurrent(): void;
  install: GhostInstallConsentPrompt;
};
type Lifecycle = Pick<ReturnType<typeof createHostPluginLifecycle>, 'bindLocalShare'>;

export interface MarketReceiverPorts {
  profileDir: string;
  tempRoot: string;
  packaged: boolean;
  version: string;
  origin(request: HostIpcHandlerContext): Origin;
  admission(): (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  lifecycle(): Lifecycle | null;
  cloud(): { userId: string; realm: string; revision: string; token: string } | null;
  endpoint(): { realm: string; plugin: string };
  profileHoldGeneration(): number;
  isHeldForDesktop(): boolean;
  request: ReturnType<typeof createHostServerApi>;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'The original local share recipient is no longer available');
}

function serverRoot(value: string, packaged: boolean) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && (packaged || url.protocol !== 'http:' ||
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) changed();
  return url.href.replace(/\/+$/, '');
}

export function createMarketReceiverSource(ports: MarketReceiverPorts) {
  const seen = new WeakSet<HostIpcHandlerContext>();
  return function capture(request: HostIpcHandlerContext) {
    const { callerDocument: document, registerReplyCheck, assertCallerAuthorized, signal: pending } = request;
    if (!document || !registerReplyCheck || !assertCallerAuthorized || !request.onReplyFinished ||
        request.caller !== 'local' || getDeviceLinkInvokeContext() || seen.has(request)) changed();
    seen.add(request);
    const origin = ports.origin(request);
    const { registration, signal: lifetime } = origin;
    const owner = { ...registration.owner };
    const { dataOwnerId: id, ownerGeneration } = owner;
    const signal = AbortSignal.any([pending, lifetime, registration.signal]);
    const lease = ports.admission() ?? changed();
    const lifecycle = ports.lifecycle() ?? changed();
    const db = getCurrentDbClientSnapshot();
    const { realm, plugin } = ports.endpoint();
    const { packaged, tempRoot } = ports;
    const root = serverRoot(plugin, packaged);
    const revision = ports.cloud()?.revision;
    const hold = ports.profileHoldGeneration();
    if (!id || !realm || !revision || !db || db.userId !== id || typeof registration.connection !== 'symbol') changed();

    function deliver() {
      signal.throwIfAborted();
      assertCallerAuthorized!();
      origin.assertDeliveryCurrent();
      const session = getActiveAppSession(), endpoint = ports.endpoint(), cloud = ports.cloud();
      if (getDeviceLinkInvokeContext() || request.caller !== 'local' || request.callerDocument !== document ||
          request.signal !== pending || origin.registration !== registration || origin.signal !== lifetime ||
          registration.document !== document || !matchesHostIpcOwnerStamp(owner, request.owner) ||
          !matchesHostIpcOwnerStamp(owner, registration.owner) || isAppSessionBoundaryPending() ||
          session.mode !== 'cloud' || session.dataOwnerId !== id || session.generation !== ownerGeneration ||
          !cloud?.token || cloud.userId !== id || cloud.realm !== realm || cloud.revision !== revision ||
          endpoint.realm !== realm || endpoint.plugin !== plugin || ports.packaged !== packaged ||
          ports.lifecycle() !== lifecycle || ports.admission() !== lease || realpathSync.native(ports.profileDir) !== lease.profile ||
          getCurrentDbClientSnapshot() !== db) changed();
      if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
      else lease.assertCurrent();
      return cloud;
    }

    function write() {
      const cloud = deliver();
      origin.assertBeforeCommit();
      lease.assertCurrent();
      if (ports.isHeldForDesktop() || ports.profileHoldGeneration() !== hold || ports.tempRoot !== tempRoot) changed();
      return cloud;
    }
    write();
    registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });

    let started = false;
    return async (args: readonly unknown[]) => {
      if (started) changed();
      started = true;
      write();
      const [snapshotId, input] = args;
      if (args.length !== 2 || !isLocalPluginSnapshotId(snapshotId) || !input || typeof input !== 'object' ||
          'url' in input || 'expiresAt' in input || 'ticket' in input) changed();
      const snapshot = parseLocalPluginShareSnapshot(input);
      if (snapshot.snapshotId !== snapshotId) changed();
      let prompted = false;
      const prompt: GhostInstallConsentPrompt = async facts => {
        write();
        if (prompted || facts.facts.ghostId !== snapshot.ghostId || facts.facts.version !== snapshot.version ||
            facts.origin !== 'local-file' || facts.initiator !== 'user' ||
            (facts.facts.kind === 'update' && facts.purpose !== 'share-replace')) changed();
        prompted = true;
        const approved = await origin.install(facts);
        write();
        return approved === true;
      };
      prompt.uiCapabilityApproval = true;
      const controller = lifecycle.bindLocalShare({
        signal,
        authority: {
          scope: () => ({ owner: id, document, realm, revision, serverRoot: root, holdGeneration: hold }),
          assertCurrent: write, assertReply: deliver,
        },
        local: {
          tempRoot: () => tempRoot,
          objectUrls: () => packaged ? undefined : { developmentObjectOrigin: new URL(root).origin },
          access(check) {
            const current = () => { check?.(); return write(); };
            return {
              owner: id, realm, shareBaseUrl: root, assertCurrent: write,
              request(service, route) {
                if (service !== 'plugin' || route !== `/api/local-plugin-shares/${snapshotId}/download`) changed();
                const { token } = current();
                return ports.request(route, {
                  baseUrl: root, method: 'GET', token, signal, cache: 'no-store', timeoutMs: 20_000,
                  headers: { 'X-Cindy-Auth-Realm': realm, 'x-cindy-version': ports.version },
                  beforeHop(base) { if (base !== root) changed(); current(); },
                  beforeDispatch() { if (current().token !== token) changed(); },
                  skipAutoRefresh: true, skipSessionInvalidation: true, transientGatewayRetries: 0,
                  maxResponseBytes: 3 * 1024 * 1024, redactErrorDetails: true, logLabel: '/api/local-plugin-shares',
                });
              },
            };
          },
        },
        async fetch(url, init, check) {
          const response = await hostOutbound.outboundFetch(url, { ...init, credentials: 'omit', redirect: 'error' }, check);
          if (!response.body || !init.signal) return response;
          const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: init.signal });
          return new Response(stream, response);
        },
      }, prompt);
      const { ghost } = await controller['plugin-market:install-local-share'](snapshotId, snapshot);
      deliver();
      return { ghost };
    };
  };
}
