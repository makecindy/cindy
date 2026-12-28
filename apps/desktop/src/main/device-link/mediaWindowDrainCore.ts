import { randomUUID, sign, type KeyObject } from 'node:crypto';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { remoteMediaTraffic } from './remoteMediaDrainCore.js';

type Check = () => void;
interface Document {
  instanceId: string;
  streamId: string;
  connectionGeneration: number;
  documentId: string;
  owner: HostIpcOwnerStamp;
  frame: object;
  check: Check;
  signal: AbortSignal;
}

export type DrainRequest = Pick<Document, 'instanceId' | 'streamId' | 'connectionGeneration' | 'documentId' | 'owner'> & {
  method: 'media.drain';
  phase: 'drain' | 'hold' | 'release';
  channel: string;
  operation: string;
  sequence: number;
  documents: string[];
};

export function drainReceiptBytes(request: DrainRequest) {
  return Buffer.from(JSON.stringify(['cindy-media-drained', 2, request.phase, request.channel, request.sequence, request.operation,
    request.instanceId, request.streamId, request.connectionGeneration, request.documentId,
    request.owner.dataOwnerId, request.owner.ownerGeneration, request.documents, 0, 0, request.phase === 'hold' ? 'paused' : 'released']));
}

function changed(): never { throw Error('REMOTE_MEDIA_PARTICIPANTS_CHANGED'); }

export function createMediaWindows(key: KeyObject) {
  const live = new Map<object, Document>();
  let revision = 0;
  let busy = false;
  return {
    invalidate() { revision++; },
    enroll(doc: Document) {
      doc.signal.throwIfAborted();
      live.set(doc.frame, doc);
      revision++;
      doc.signal.addEventListener('abort', () => {
        if (live.get(doc.frame) === doc) {
          live.delete(doc.frame);
          revision++;
        }
      }, { once: true });
    },
    connect(ports: {
      instanceId: string;
      owner(): HostIpcOwnerStamp;
      frames(): object[];
      check: Check;
      clear(): Check;
    }) {
      const channel = randomUUID();
      let sequence = 0;
      let pending: { bytes: Buffer; check: Check } | undefined;
      let held: { release: Check; bytes: Buffer } | undefined;
      let released: Buffer | undefined;
      let closed = false;
      function finish() {
        if (!held) return;
        held.release();
        held = undefined;
        busy = false;
      }
      async function drain(request: DrainRequest, signal: AbortSignal) {
        if (closed || request.method !== 'media.drain') changed();
        if (request.phase === 'release') {
          const bytes = drainReceiptBytes(request);
          if (held) {
            if (!held.bytes.equals(bytes)) changed();
            finish();
            released = bytes;
          } else if (!released?.equals(bytes)) changed();
          return sign(null, bytes, key).toString('base64url');
        }
        if (request.phase === 'hold') {
          const proof = pending;
          if (!proof || busy || !proof.bytes.equals(drainReceiptBytes(request))) changed();
          pending = undefined;
          const bytes = drainReceiptBytes({ ...request, phase: 'release' });
          busy = true;
          const release = remoteMediaTraffic.pause();
          held = { bytes, release };
          await release.drain();
          signal.throwIfAborted();
          if (held?.release !== release) changed();
          release.assertDrained();
          proof.check();
          return sign(null, proof.bytes, key).toString('base64url');
        }
        if (busy || request.phase !== 'drain' || request.channel !== channel ||
            !Number.isSafeInteger(request.sequence) || request.sequence <= sequence ||
            typeof request.operation !== 'string' || !/^[a-f0-9-]{36}$/.test(request.operation) ||
            request.instanceId !== ports.instanceId || !Array.isArray(request.documents)) changed();
        released = undefined;
        sequence = request.sequence;
        pending = undefined;
        const initial = revision;
        const documents = [...live.values()];
        const names = documents.map(doc => doc.documentId).sort();
        const assertCurrent = () => {
          ports.check();
          signal.throwIfAborted();
          const frames = ports.frames();
          if (closed || initial !== revision || !matchesHostIpcOwnerStamp(ports.owner(), request.owner) ||
              !names.length || names.length !== frames.length || names.length !== request.documents.length ||
              new Set(frames).size !== frames.length || new Set(names).size !== names.length ||
              frames.some(frame => !live.has(frame)) || names.some((name, i) => name !== request.documents[i]) ||
              !documents.some(doc => doc.documentId === request.documentId && doc.streamId === request.streamId &&
                doc.connectionGeneration === request.connectionGeneration)) changed();
          for (const doc of documents) {
            doc.signal.throwIfAborted();
            doc.check();
            if (doc.instanceId !== request.instanceId || !matchesHostIpcOwnerStamp(doc.owner, request.owner)) changed();
          }
          if (initial !== revision) changed();
        };
        assertCurrent();
        busy = true;
        try {
          const release = remoteMediaTraffic.pause();
          const epoch = remoteMediaTraffic.generation();
          let empty: Check;
          try {
            const aborted = Promise.withResolvers<never>();
            const interrupt = () => aborted.reject(Error('MEDIA_DRAIN_INTERRUPTED'));
            signal.addEventListener('abort', interrupt, { once: true });
            try {
              signal.throwIfAborted();
              await Promise.race([release.drain(), aborted.promise]);
            } finally { signal.removeEventListener('abort', interrupt); }
            assertCurrent();
            release.assertDrained();
            empty = ports.clear();
            empty();
            release.assertDrained();
            if (remoteMediaTraffic.generation() !== epoch) changed();
          } finally { release(); }
          assertCurrent();
          empty();
          const activity = remoteMediaTraffic.activity();
          const check = (offset = 2) => {
            assertCurrent();
            empty();
            if (remoteMediaTraffic.generation() !== epoch + offset || remoteMediaTraffic.activity() !== activity) changed();
          };
          check(1);
          pending = { bytes: drainReceiptBytes({ ...request, phase: 'hold' }), check };
          return sign(null, drainReceiptBytes(request), key).toString('base64url');
        } finally { busy = false; }
      }
      return { channel, drain, close() { closed = true; pending = undefined; finish(); } };
    },
  };
}
