import { DEVICE_LINK_SETTINGS_OBSERVATION_IPC, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import type { ControlAttestation, ControlCommit } from './controlCommitCore.js';

export const deviceLinkSettingsObservation: HostIpcEntry = DEVICE_LINK_SETTINGS_OBSERVATION_IPC[0];

export interface DesktopControlCommits {
  latest(): ControlCommit | undefined;
  attest(): Promise<ControlAttestation | undefined>;
  subscribe(listener: (commit: ControlCommit | null) => void): () => void;
}

function unavailable(): never {
  throw createIpcError('PRECONDITION_FAILED', 'Desktop settings observation unavailable');
}

export interface SettingsObservationOptions {
  readonly onStop?: (reason: unknown, settled: Promise<void>) => void;
}

export async function openSettingsObservation(proxy: Pick<HostIpcProxy, 'supports' | 'invoke'>, source: DesktopControlCommits,
  document: { id: string; signal: AbortSignal }, check: () => void, options?: SettingsObservationOptions) {
  check();
  if (await proxy.supports(deviceLinkSettingsObservation) !== true) unavailable();
  check();
  const queued: ControlCommit[] = [];
  let failure: unknown;
  let stopped = false;
  let epoch: string | undefined;
  let attested = false;
  let chain = Promise.resolve();
  let off = () => {};
  const aborted = () => stop(document.signal.reason);
  function stop(reason: unknown, handback = false) {
    if (stopped) return;
    stopped = true;
    failure = reason;
    off();
    document.signal.removeEventListener('abort', aborted);
    const closing = epoch;
    epoch = undefined;
    if (closing) chain = chain.then(() => send({ operation: 'close', epoch: closing, ...handback ? { handback: true } : {} }).then(() => {}, () => {}));
    try { options?.onStop?.(reason, chain); } catch {}
  }
  async function send(message: object) {
    document.signal.throwIfAborted();
    check();
    const reply = await proxy.invoke(deviceLinkSettingsObservation, [message], document);
    check();
    return reply;
  }
  function pump(commit: ControlCommit) {
    chain = chain.then(async () => {
      if (stopped || !epoch) return;
      try {
        const reply = await send({ operation: 'commit', epoch, observer: commit.observer, seq: commit.seq,
          version: commit.version, counts: commit.counts });
        if (!reply || typeof reply !== 'object' || !('epoch' in reply && 'seq' in reply) ||
            reply.epoch !== epoch || reply.seq !== commit.seq) unavailable();
      } catch (error) { stop(error); }
    });
  }
  off = source.subscribe(commit => {
    if (!commit) return stop(createIpcError('PRECONDITION_FAILED', 'Desktop settings writer retired'));
    if (attested) pump(commit);
    else queued.push(commit);
  });
  if (!stopped) {
    if (document.signal.aborted) aborted();
    else document.signal.addEventListener('abort', aborted, { once: true });
  }
  try {
    const first = source.latest();
    if (!first || stopped) unavailable();
    const reply = await send({ operation: 'open', observer: first.observer, seq: first.seq, pid: process.pid });
    if (!reply || typeof reply !== 'object' || !('epoch' in reply && 'seq' in reply) ||
        typeof reply.epoch !== 'string' || reply.seq !== first.seq) unavailable();
    if (stopped) {
      const orphan = reply.epoch;
      chain = chain.then(() => send({ operation: 'close', epoch: orphan }).then(() => {}, () => {}));
      await chain;
      unavailable();
    }
    epoch = reply.epoch;
    const proof = await source.attest();
    check();
    if (!proof || stopped || !epoch || proof.observer !== first.observer || proof.seq < first.seq) unavailable();
    const confirmed = await send({ operation: 'attest', epoch, observer: proof.observer, seq: proof.seq,
      version: proof.version, digest: proof.digest, counts: proof.counts });
    if (!confirmed || typeof confirmed !== 'object' || !('epoch' in confirmed && 'seq' in confirmed) ||
        confirmed.epoch !== epoch || confirmed.seq !== proof.seq || stopped) unavailable();
    attested = true;
    for (const commit of queued.splice(0)) if (commit.seq > proof.seq) pump(commit);
  } catch (error) {
    stop(error);
    throw error;
  }
  return Object.freeze({
    epoch: epoch!,
    async settled() {
      await chain;
      if (stopped) throw failure ?? unavailable();
    },
    close() {
      stop(createIpcError('PRECONDITION_FAILED', 'Desktop settings observation closed'), true);
      return chain;
    },
  });
}
