import { randomUUID } from 'node:crypto';
import { LEGAL_TERMS_VERSION } from '../../shared/legalTermsVersion.js';
import {
  createAnalyticsSettingsSnapshot, createLegalTermsProcess, type AnalyticsSettingsSnapshot,
  type LocalSettingsWriter, type RegisteredSettingsWindow,
} from '../host-window-adapters/localSettingsWindowCore.js';
import type { ReporterAuthority, createReporterHandoverCore } from './reporterHandoverCore.js';

type Registration = {
  readonly owner: ReturnType<ReporterAuthority['owner']>;
  readonly signal: AbortSignal;
};

export type AnalyticsWindowAuthority = Omit<ReporterAuthority, 'acceptTerms' | 'assertPeer' | 'notify'> &
  Pick<LocalSettingsWriter, 'withPreferenceWriter'> & {
    window(registration: Registration): RegisteredSettingsWindow | null;
  };

type Ports = Pick<LocalSettingsWriter, 'analyticsSettingsPayload'> & {
  connect(authority: ReporterAuthority): ReturnType<typeof createReporterHandoverCore>;
  alreadySaved(version: string): boolean;
  save(check: () => void): boolean;
};

function expired(): never {
  throw new Error('Statistics window is no longer current');
}

export function createAnalyticsWindowReporter(authority: AnalyticsWindowAuthority, ports: Ports) {
  const { profile, generation } = authority;
  const owner = Object.freeze({ ...authority.owner() });
  const peers = new Map<string, AnalyticsSettingsSnapshot>();
  const documents = new Map<Registration, { peer: string; target: RegisteredSettingsWindow; retire(): void }>();
  const sessionOnly = new Error('Legal terms accepted for this session');
  let stopped = false;
  function check() {
    const stamp = authority.owner();
    if (stopped || generation !== authority.generation || profile !== authority.profile || !owner.dataOwnerId ||
        owner.dataOwnerId !== stamp.dataOwnerId || owner.ownerGeneration !== stamp.ownerGeneration) expired();
    authority.assertExclusive();
  }
  check();
  const terms = createLegalTermsProcess({
    profile,
    owner: () => authority.owner().dataOwnerId,
    generation: () => authority.owner().ownerGeneration,
    windows: () => Array.from(documents.values(), entry => entry.target),
    alreadySaved: ports.alreadySaved,
    persist(version, beforePublish) {
      if (version !== LEGAL_TERMS_VERSION) expired();
      beforePublish();
      if (!ports.save(beforePublish)) throw sessionOnly;
      return true;
    },
    allowSessionOnly: error => error === sessionOnly,
  });
  const current = (peer: string) => {
    const snapshot = peers.get(peer) ?? expired();
    snapshot.current();
    return snapshot;
  };
  const reporter = ports.connect({
    profile, generation, assertExclusive: check,
    owner: () => authority.owner(), database: () => authority.database(),
    assertPeer(peer) { current(peer); },
    acceptTerms(guard) { terms.accept(guard); },
    notify(peer, settings, deliver) { current(peer).notify(settings, deliver); },
  });
  function forget(registration: Registration) {
    const previous = documents.get(registration);
    if (!previous) return;
    peers.delete(previous.peer);
    documents.delete(registration);
    registration.signal.removeEventListener('abort', previous.retire);
  }
  function peer(registration: Registration) {
    check();
    if (registration.signal.aborted || registration.owner.dataOwnerId !== owner.dataOwnerId ||
        registration.owner.ownerGeneration !== owner.ownerGeneration) expired();
    const old = documents.get(registration);
    if (old) {
      current(old.peer);
      return old.peer;
    }
    const original = authority.window(registration) ?? expired();
    const assertCurrent = () => {
      check();
      if (registration.signal.aborted || authority.window(registration) !== original ||
          original.document !== registration || original.profile !== profile || original.owner !== owner.dataOwnerId ||
          original.generation !== owner.ownerGeneration) expired();
      original.assertCurrent();
    };
    const target: RegisteredSettingsWindow = {
      profile, owner: owner.dataOwnerId, generation: owner.ownerGeneration, document: registration, assertCurrent,
      send(channel, value) { assertCurrent(); original.send(channel, value); },
    };
    const snapshot = createAnalyticsSettingsSnapshot({
      profile, terms, analyticsSettingsPayload: ports.analyticsSettingsPayload,
      withPreferenceWriter: apply => authority.withPreferenceWriter(apply),
    }, target);
    snapshot.current();
    const id = randomUUID();
    const retire = () => forget(registration);
    documents.set(registration, { peer: id, target, retire });
    peers.set(id, snapshot);
    registration.signal.addEventListener('abort', retire, { once: true });
    return id;
  }
  return {
    peer,
    analyticsReporter: {
      ...reporter, terms,
      settings(registration: Registration) {
        const entry = documents.get(registration);
        return entry ? current(entry.peer) : null;
      },
      stopAndDrain(ticket: string) {
        stopped = true;
        for (const registration of documents.keys()) forget(registration);
        return reporter.stopAndDrain(ticket);
      },
    },
  };
}
