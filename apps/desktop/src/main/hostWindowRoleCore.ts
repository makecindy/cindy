import { normalizeOllamaPullName } from '../shared/localModelRuntime.js';
import { createMediaWindows } from './device-link/mediaWindowDrainCore.js';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron';
import type { HostWallpaperStream } from '@cindy/maker-shared/host-event-stream';
import {
  captureTrafficOpenSigningMessage,
  captureTrafficRetireSigningMessage,
  isCaptureTrafficWindowRole,
  matchesHostIpcOwnerStamp,
  validateCaptureTrafficStreams,
  type CaptureTrafficStreamSpec,
  type CaptureTrafficWindowRole,
} from '@cindy/maker-shared/host-ipc-registry';
import { WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL } from '../shared/appearanceSettings.js';
import { MARKET_INSTALL_PROGRESS_PUSH_CHANNEL } from '../../../../packages/maker-shared/src/hostMarketInstallProtocol.js';
import { createIpcError } from '../shared/ipc-errors.js';
import type { ModelPageConnection } from '../shared/officialModelPaging.js';
import type { HostIpcOwnerView } from './host-ipc-proxy.js';
import { isRegionalRequest, regionalConnectionId, regionalDesktopId, regionalSigningBytes, type RegionalCommand } from './im/regionalControlProtocolCore.js';

import { captureConsent, type ConsentChannel } from './privacyConsentCore.js';
import { contributionHandoffMessage, type ContributionHandoffReceipt } from './plugin-contributions/contributionHandoffProofCore.js';

const identity = generateKeyPairSync('ed25519');
export const mediaWindows = createMediaWindows(identity.privateKey);
export const nativeWindowPublicKey = identity.publicKey;
export const nativeWindowPublicKeySpki = nativeWindowPublicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Role = 'main' | 'secondary';
type SenderEvent = IpcMainEvent | IpcMainInvokeEvent;
type Document = { id: string; abort: AbortController };
export interface CaptureTrafficWindowInput {
  readonly role: CaptureTrafficWindowRole;
  readonly streams: readonly CaptureTrafficStreamSpec[];
  check(): void;
  isRetiring(): boolean;
}
type WindowSource = {
  main(): BrowserWindow | null;
  fromSender(sender: WebContents): BrowserWindow | null;
  secondary(window: BrowserWindow): boolean;
  trusted(window: BrowserWindow): boolean;
  shell(url: string): boolean;
};

function identify(source: WindowSource, sender: WebContents, frame: WebFrameMain | null) {
  try {
    if (!frame || sender.isDestroyed() || frame !== sender.mainFrame || frame.parent !== null
      || frame.detached || frame.isDestroyed()) return;
    const window = source.fromSender(sender);
    if (!window || window.isDestroyed() || window.webContents !== sender || !source.trusted(window)) return;
    const role: Role | undefined = window === source.main() ? 'main' : source.secondary(window) ? 'secondary' : undefined;
    if (!role) return;
    const url = new URL(frame.url);
    if (role === 'secondary') {
      if (url.searchParams.get('secondaryWindow') !== '1') return;
      url.searchParams.delete('secondaryWindow');
    }
    if (source.shell(url.href)) return { window, role, frame };
  } catch { return; }
}

function expired(): never {
  throw createIpcError('PERMISSION_DENIED', 'Original Host window retired');
}

export function stripWindowMetadata(args: readonly unknown[]) {
  return args.map(arg => {
    if (!arg || typeof arg !== 'object' || Array.isArray(arg)
      || !('windowRole' in arg || 'windowBinding' in arg || 'captureRetireProof' in arg)) return arg;
    const { windowRole, windowBinding, captureRetireProof, ...rest } = arg as Record<string, unknown>;
    return rest;
  });
}

export function createHostWindowRoles(source: WindowSource) {
  type Target = { id: string; senderId: number; frame: WebFrameMain; role: Role; check(): void; revoke(): void };
  type CaptureTarget = {
    id: string;
    frame: WebFrameMain;
    role: CaptureTrafficWindowRole;
    streams: readonly CaptureTrafficStreamSpec[];
    check(): void;
    isRetiring(): boolean;
    revoke(): void;
  };
  const targets = new WeakMap<AbortSignal, Target>();
  const captureTargets = new WeakMap<AbortSignal, CaptureTarget>();
  const documentSignals = new Map<string, AbortSignal>();
  const trackDocument = (id: string, signal: AbortSignal) => {
    documentSignals.set(id, signal);
    signal.addEventListener('abort', () => {
      if (documentSignals.get(id) === signal) documentSignals.delete(id);
    }, { once: true });
  };
  let main: Target | undefined;
  let ready: HostWallpaperStream | undefined;
  let generation = 0;

  function capture({ sender, senderFrame }: SenderEvent, doc: Document, waitsForConnection = false) {
    const signal = doc.abort.signal;
    if (captureTargets.has(signal)) expired();
    if (signal.aborted || (!ready && !waitsForConnection)) return;
    const previous = targets.get(signal);
    if (previous) {
      if (senderFrame !== previous.frame) expired();
      previous.check();
      return;
    }
    const original = identify(source, sender, senderFrame);
    if (!original) return;
    const { window, role, frame } = original;
    const revoke = () => doc.abort.abort(createIpcError('CONNECTION_CANCELLED', 'Window replaced'));
    const target: Target = { id: doc.id, senderId: sender.id, frame, role, revoke,
      check() {
        const current = identify(source, sender, frame);
        if (signal.aborted || targets.get(signal) !== target || current?.window !== window || current.role !== role) {
          revoke();
          expired();
        }
      },
    };
    if (role === 'main') {
      main?.revoke();
      main = target;
    }
    targets.set(signal, target);
    trackDocument(doc.id, signal);
    signal.addEventListener('abort', () => {
      targets.delete(signal);
      if (main === target) main = undefined;
    }, { once: true });
  }

  function captureTrafficWindow({ sender, senderFrame }: SenderEvent, doc: Document, input: CaptureTrafficWindowInput) {
    const signal = doc.abort.signal;
    if (signal.aborted || targets.has(signal)) expired();
    if (!isCaptureTrafficWindowRole(input.role)) expired();
    const validatedStreams = validateCaptureTrafficStreams(input.role, input.streams);
    if (!validatedStreams) expired();
    if (!senderFrame || sender.isDestroyed() || senderFrame !== sender.mainFrame || senderFrame.parent !== null
      || senderFrame.detached || senderFrame.isDestroyed()) expired();
    if (identify(source, sender, senderFrame)) expired();
    const previous = captureTargets.get(signal);
    if (previous) {
      if (senderFrame !== previous.frame || previous.role !== input.role) expired();
      previous.check();
      return;
    }
    const frame = senderFrame;
    const revoke = () => doc.abort.abort(createIpcError('CONNECTION_CANCELLED', 'Capture window replaced'));
    const check = () => {
      try {
        if (signal.aborted || captureTargets.get(signal) !== target || sender.isDestroyed()
          || frame !== sender.mainFrame || frame.parent !== null || frame.detached || frame.isDestroyed()
          || identify(source, sender, frame)) {
          revoke();
          expired();
        }
        input.check();
      } catch {
        revoke();
        expired();
      }
    };
    const target: CaptureTarget = {
      id: doc.id,
      frame,
      role: input.role,
      streams: validatedStreams,
      check,
      isRetiring: () => {
        check();
        return input.isRetiring();
      },
      revoke,
    };
    captureTargets.set(signal, target);
    trackDocument(doc.id, signal);
    signal.addEventListener('abort', () => {
      captureTargets.delete(signal);
    }, { once: true });
    check();
  }

  function open(
    documentId: string,
    signal: AbortSignal,
    stream: ModelPageConnection,
    owner: HostIpcOwnerView,
    born: number,
    current: () => boolean,
    expectedDocumentId = documentId,
  ) {
    const target = targets.get(signal);
    const captureTarget = target ? undefined : captureTargets.get(signal);
    const progress = ready;
    if ((!target && !captureTarget) || !progress || progress.signal.aborted || progress.streamId !== stream.id) return;
    if (captureTarget) {
      captureTarget.check();
      if (captureTarget.id !== expectedDocumentId || !UUID_V7_RE.test(documentId)
        || stream.signal.aborted || !owner.canEnterApp || !owner.dataOwnerId
        || !matchesHostIpcOwnerStamp(stream.owner, owner)) expired();
      const ownerStamp = Object.freeze({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration });
      const instanceId = stream.instance, streamId = stream.id, connectionGeneration = generation;
      const challenge = progress.windowChallenge;
      if (!challenge) return expired();
      const message = captureTrafficOpenSigningMessage({
        instanceId,
        streamId,
        challenge,
        connectionGeneration,
        documentId,
        born,
        owner: ownerStamp,
        windowRole: captureTarget.role,
        streams: captureTarget.streams,
      });
      const proof = sign(null, Buffer.from(message), identity.privateKey).toString('base64url');
      const lifetime = new AbortController();
      const active = AbortSignal.any([signal, stream.signal, progress.signal, lifetime.signal]);
      const check = () => {
        if (active.aborted || ready !== progress || !current()) expired();
        captureTarget.check();
      };
      return {
        kind: 'capture-traffic' as const,
        metadata: {
          version: 1 as const,
          kind: 'capture-traffic' as const,
          windowRole: captureTarget.role,
          streamId: stream.id,
          connectionGeneration,
          documentId,
          ownerStamp,
          streams: captureTarget.streams,
          proof,
        },
        check,
        signCaptureRetiring(ticket: string) {
          check();
          if (typeof ticket !== 'string' || !ticket || generation !== connectionGeneration
            || stream.instance !== instanceId || stream.id !== streamId
            || !matchesHostIpcOwnerStamp(stream.owner, ownerStamp) || !captureTarget.isRetiring()) {
            expired();
          }
          const retireMessage = captureTrafficRetireSigningMessage({
            instanceId,
            streamId,
            challenge,
            connectionGeneration,
            documentId,
            ticket,
            owner: ownerStamp,
            windowRole: captureTarget.role,
          });
          const retireProof = sign(null, Buffer.from(retireMessage), identity.privateKey).toString('base64url');
          return {
            version: 1 as const,
            kind: 'capture-traffic-retire' as const,
            windowRole: captureTarget.role,
            streamId,
            connectionGeneration,
            documentId,
            ownerStamp,
            proof: retireProof,
          };
        },
        stop: () => lifetime.abort(),
        subscribe: () => undefined,
      };
    }
    if (!target) return;
    target.check();
    if (target.id !== expectedDocumentId || (documentId !== expectedDocumentId && !UUID_V7_RE.test(documentId)) ||
        stream.signal.aborted || !owner.canEnterApp || !owner.dataOwnerId ||
        !matchesHostIpcOwnerStamp(stream.owner, owner)) expired();
    const ownerStamp = Object.freeze({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration });
    const instanceId = stream.instance, streamId = stream.id, connectionGeneration = generation;
    const message = JSON.stringify(['cindy-window-open', 1, 2, stream.instance, stream.id, progress.windowChallenge,
      generation, documentId, born, ownerStamp.dataOwnerId, ownerStamp.ownerGeneration, target.role]);
    const proof = sign(null, Buffer.from(message), identity.privateKey).toString('base64url');
    const lifetime = new AbortController();
    const active = AbortSignal.any([signal, stream.signal, progress.signal, lifetime.signal]);
    const check = () => {
      if (active.aborted || ready !== progress || !current()) expired();
      target.check();
    };
    progress.subscribeMarketInstallProgress?.(documentId, active, (event, stamp) => {
      check();
      if (matchesHostIpcOwnerStamp(stamp, ownerStamp)) {
        target.frame.send(MARKET_INSTALL_PROGRESS_PUSH_CHANNEL, event, ownerStamp);
      }
    });
    mediaWindows.enroll({ frame: target.frame, documentId, instanceId, streamId, connectionGeneration,
      owner: ownerStamp, signal: active, check });
    return {
      signal: active, senderId: target.senderId,
      metadata: { version: 1, windowRole: target.role, streamId: stream.id, connectionGeneration: generation,
        documentId, ownerStamp, proof },
      check,
      signNativeOAuth(ticket: string, channel: string, request: string, step: string) {
        check();
        if (!/^maker:(claude|xai)-oauth:(login|cancel|logout)$/.test(channel)) expired();
        const expires = Date.now() + 30_000;
        const payload = JSON.stringify(['cindy-native-oauth', 1, ticket, channel, request, step, expires]);
        return { request, step, expires, proof: sign(null, Buffer.from(payload), identity.privateKey).toString('base64url') };
      },
      signRegionalControl(documentTicket: string, command: RegionalCommand) {
        check();
        if (generation !== connectionGeneration || stream.instance !== instanceId || stream.id !== streamId
          || !matchesHostIpcOwnerStamp(stream.owner, ownerStamp)
          || (target.role !== 'main' && !command.operation.startsWith('wx.'))) expired();
        const request = { ...command, version: 2 as const, requestId: randomUUID(), expiresAt: Date.now() + 30_000,
          owner: ownerStamp, peerInstance: regionalDesktopId(instanceId, identity.publicKey), documentTicket };
        if (!isRegionalRequest(request)) expired();
        const connectionId = regionalConnectionId(streamId, documentId, documentTicket);
        const bytes = regionalSigningBytes({ instanceId, streamId, documentId, connectionGeneration, connectionId }, request);
        return { ...request, proof: sign(null, bytes, identity.privateKey).toString('base64url') };
      },
      contributionHandoff: {
        assertCurrent: check,
        binding: () => ({ instance: instanceId, streamId, connectionGeneration, documentId, windowRole: target.role,
          dataOwnerId: ownerStamp.dataOwnerId, ownerGeneration: ownerStamp.ownerGeneration }),
        signContributionHandoff(unsigned: Omit<ContributionHandoffReceipt, 'proof'>) {
          check();
          if (generation !== connectionGeneration || stream.instance !== instanceId || stream.id !== streamId
            || !matchesHostIpcOwnerStamp(stream.owner, ownerStamp) || unsigned.version !== 1
            || unsigned.instance !== instanceId || unsigned.streamId !== streamId
            || unsigned.connectionGeneration !== connectionGeneration || unsigned.documentId !== documentId
            || unsigned.windowRole !== target.role || unsigned.dataOwnerId !== ownerStamp.dataOwnerId
            || unsigned.ownerGeneration !== ownerStamp.ownerGeneration) expired();
          return sign(null, Buffer.from(contributionHandoffMessage(unsigned)), identity.privateKey).toString('base64url');
        },
      },
      stop: () => lifetime.abort(),
      subscribe(channel: string, args: readonly unknown[]) {
        check();
        const model = channel === 'maker:local-model:pull' ? 'pull' : channel === 'maker:local-model:install' ? 'install' : null;
        if (model) {
          if (!progress.models) expired();
          const name = typeof args[0] === 'string' && normalizeOllamaPullName(args[0]);
          const downloadId = randomUUID();
          const unsubscribe = progress.models(documentId, downloadId, model, active, value => {
            check();
            if (model === 'pull' && value.name !== name) return;
            target.frame.send(model === 'pull' ? 'maker:local-model:pull-progress' : 'maker:local-model:install-progress', value);
          });
          return { downloadId, unsubscribe };
        }
        const kind = channel === 'appearance-settings:ensure-wallpaper-image' ? 'image'
          : channel === 'appearance-settings:ensure-wallpaper-video' ? 'video' : undefined;
        if (!kind) return;
        const downloadId = randomUUID();
        const unsubscribe = progress.subscribe(documentId, downloadId, active, value => {
          if (value.kind !== kind || value.wallpaperId !== args[0]) return;
          check();
          target.frame.send(WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL, value);
        });
        return { downloadId, unsubscribe };
      },
    };
  }
  return {
    consent({ sender, senderFrame }: SenderEvent, doc: Parameters<typeof captureConsent>[1],
      channel: ConsentChannel, sourcePorts: Omit<Parameters<typeof captureConsent>[0], 'assertCurrent'>) {
      const target = identify(source, sender, senderFrame) ?? expired();
      return captureConsent({
        ...sourcePorts,
        assertCurrent() {
          const now = identify(source, sender, senderFrame);
          if (now?.window !== target.window || now.role !== target.role) expired();
        },
      }, doc, target.role, channel, identity.privateKey);
    },
    capture, captureTrafficWindow, open, replaceMain() { main?.revoke(); },
    documentSignal: (id: string) => documentSignals.get(id),
    ready(stream: HostWallpaperStream) {
      if (stream.signal.aborted || ready === stream) return;
      const challenge = stream.windowChallenge;
      if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)
        || Buffer.from(challenge, 'base64url').toString('base64url') !== challenge) return;
      generation++;
      ready = stream;
      stream.signal.addEventListener('abort', () => { if (ready === stream) ready = undefined; }, { once: true });
    },
  };
}

export type HostWindowRoles = ReturnType<typeof createHostWindowRoles>;
