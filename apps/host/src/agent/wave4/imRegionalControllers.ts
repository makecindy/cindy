import { assertRegionalDelivery, type RegionalIdentity } from '../../../../desktop/src/main/im/regionalOwnershipCore.js';
import type { DomesticRuntimeLease } from '../../../../desktop/src/main/im/domesticImOwnershipCore.js';
import type { createRequestDocumentRegistry, DocumentRegistration } from '../../assembly/request-document.js';
import { createDomesticImSources, type DomesticImSources } from '../im-domestic-sources.js';
import { assertHostTaskOwner } from '../provisional-session-commit.js';
import type { createImRegionalHandover } from './imRegionalHandover.js';
import { holdImAccountBoundary } from './imAccountBoundaryOwners.js';
import { createImRegionalPush, type SendToDocument } from './imRegionalPush.js';

type Control = ReturnType<ReturnType<typeof createImRegionalHandover>['forRequest']>;
type Term = NonNullable<Awaited<ReturnType<Control['take']>>['lease']>;
type Platform = 'dingtalk' | 'wecom';

export interface RegionalControllerPorts extends Omit<DomesticImSources, 'slots' | 'captureBot' | 'broadcast' | 'regional'> {
  bindPair?(check: () => void): Pick<DomesticImSources, 'attach' | 'media' | 'files' | 'personalChannelChanged'>;
  identity: RegionalIdentity;
  lease: Term;
  isPackaged: boolean;
  captureDocument: ReturnType<typeof createRequestDocumentRegistry>['capture'];
  sendToDocument: SendToDocument;
  canSendToDocument?(registration: DocumentRegistration, channel: string): boolean;
}

function retired(): never { throw new Error('[PRECONDITION_FAILED] Regional IM controller unavailable'); }

export function createImRegionalControllers(ports: RegionalControllerPorts) {
  const { lease } = ports;
  const { dataOwnerId: account, ownerGeneration: generation, realm, profile, instance } = ports.identity;
  const hold = ports.profileHoldGeneration();
  const stamp = { dataOwnerId: account, ownerGeneration: generation };
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lease.signal, lifetime.signal]);
  const resources = new Map<string, ReturnType<Term['reserveCredential']>>();
  let controllers: Parameters<DomesticImSources['attach']>[0] | undefined;
  let boundary: ReturnType<typeof holdImAccountBoundary> | undefined;
  let ready = false, closed = false;

  function retained() {
    signal.throwIfAborted();
    boundary?.assertCurrent();
    assertHostTaskOwner(ports, stamp);
    ports.assertProfileCurrent();
    if (ports.identity.dataOwnerId !== account || ports.identity.ownerGeneration !== generation ||
        ports.lease !== lease || ports.identity.realm !== realm || ports.identity.instance !== instance ||
        ports.profileDir !== profile || ports.identity.profile !== profile || lease.holder !== 'host') retired();
    assertRegionalDelivery(lease);
  }
  function write() {
    retained();
    ports.assertWritable();
    if (hold !== ports.profileHoldGeneration()) retired();
    lease.assertCurrent();
  }
  function slot(platform: Platform, bot = 'personal'): DomesticRuntimeLease {
    return { owner: account, platform, bot, holder: 'host', signal, assertCurrent: write, assertDelivery: retained };
  }
  write();
  const startup = lease.claimStartup();
  const push = createImRegionalPush({
    currentLease() {
      try { retained(); return { account, generation, realm, epoch: lease.epoch }; } catch { return null; }
    },
    currentInstance: kind => kind === 'dingtalkBot' ? controllers?.dingtalk ?? null :
      kind === 'personal' || kind === 'wecomBot' ? controllers?.wecom ?? null : null,
    sendToDocument: ports.sendToDocument,
  });
  const personal = ports.bindPair?.(write) ?? ports;
  const source = createDomesticImSources({
    ...ports, media: personal.media, files: personal.files, personalChannelChanged: personal.personalChannelChanged, assertProfileCurrent: retained, assertWritable: write,
    slots: { dingtalk: slot('dingtalk'), wecom: slot('wecom') },
    captureBot({ platform, bot, owner }, holder) {
      write();
      if (platform === 'wechat' || owner !== account || holder !== 'host' || !bot || bot === 'personal') retired();
      const key = JSON.stringify([platform, bot]);
      const resource = resources.get(key) ?? lease.reserveCredential(platform, bot, () => { if (!closed) retired(); });
      resources.set(key, resource);
      return { ...slot(platform, bot),
        assertCurrent() { write(); resource.assertCurrent(); },
        assertDelivery() { retained(); assertRegionalDelivery(resource); } };
    },
    attach(pair) {
      write();
      controllers = pair;
      return personal.attach(pair);
    },
    broadcast: retired,
    regional: {
      push, isPackaged: ports.isPackaged,
      canSendToDocument: ports.canSendToDocument,
      captureDocument(ctx) {
        write();
        if (!ready || ctx.nativeHostInstance !== instance) retired();
        return ports.captureDocument(ctx, () => ports.readOwnerStamp(), { assertCurrent: retained });
      },
    },
  });
  signal.addEventListener('abort', push.close, { once: true });
  let opening: Promise<void> | undefined, started: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  function dispose(): Promise<void> {
    if (closing) return closing;
    ready = false;
    const job = Promise.withResolvers<void>();
    closing = job.promise;
    lifetime.abort();
    void source.dispose().then(async () => {
      await opening?.catch(() => {});
      closed = true;
      for (const resource of resources.values()) resource.releaseAfterClose();
      resources.clear();
    }).then(job.resolve, error => { closing = undefined; job.reject(error); });
    return job.promise;
  }
  return {
    bindings: source.bindings, providers: source.providers, dispose,
    start() {
      write();
      if (started) return started;
      boundary = holdImAccountBoundary(profile, stamp, signal);
      opening = Promise.resolve().then(async () => {
        startup();
        write();
        const results = await Promise.allSettled([source.start('dingtalk'), source.start('wecom')]);
        startup();
        write();
        if (results.some(r => r.status === 'rejected')) throw new Error('IM_TRANSPORT_START_UNCONFIRMED');
        ready = true;
      });
      return started = opening.catch(async error => {
        await dispose();
        throw error;
      });
    },
  };
}
