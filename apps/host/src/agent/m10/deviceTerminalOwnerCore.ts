import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { readSshDeviceAccessRecord } from '../../../../desktop/src/main/ssh-access/sshDeviceAccessRecord.js';
import { resolveTerminalTarget } from '../../../../desktop/src/main/device-terminal-window/deviceTerminalCommandsCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { defaultPtySpawn } from '../../../../desktop/src/main/terminal/ptyFactory.js';
import { DEVICE_TERMINAL_RECOVERY_GRACE_MS } from '../../../../desktop/src/shared/deviceTerminal.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { terminalStream } from '../../ipc/deviceTerminalStreamCore.js';
import { createDeviceTerminalExecutor } from '../../assembly/device-terminal-executor.js';
import type { SharedWiringServices } from '../../assembly/wiring/services.js';
import { captureHostTaskWriteAdmission } from '../provisional-session-commit.js';
import { createTerminalDocumentHandoff, type TerminalSource } from './terminalDocumentHandoff.js';

export type TerminalServices = Pick<SharedWiringServices, 'captureDocument' | 'ownerBoundary' | 'profileHolds' |
  'admission' | 'profileDir' | 'taskWriteAdmission' | 'targetedConfirmations' | 'captureDeviceAuthority' | 'hostSsh'>
  & { readonly currentDeviceId: string | null };

function denied(): never {
  return throwIpcError('PERMISSION_DENIED', 'Device terminal unavailable');
}

function revision(file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile()) denied();
  return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join('/');
}

export function createDeviceTerminalOwner(
  s: TerminalServices, spawn = defaultPtySpawn, streamFor = terminalStream,
  options: { recoveryGraceMs?: number } = {},
) {
  const tickets = new Map<string, ReturnType<typeof reserve>>();
  const active = new WeakMap<object, ReturnType<typeof reserve>>();
  const graceMs = options.recoveryGraceMs ?? DEVICE_TERMINAL_RECOVERY_GRACE_MS;

  function caller(request: HostIpcHandlerContext) {
    const scope = s.captureDocument(request);
    const stream = streamFor(request);
    if (request.caller !== 'local' || getDeviceLinkInvokeContext() || !scope || !stream) denied();
    scope.assertCurrent();
    stream.assertCurrent();
    return { ...scope, stream };
  }

  function reserve(origin: ReturnType<typeof caller>, deviceId: string, name: string) {
    const { registration, stream } = origin;
    const { dataOwnerId: owner, ownerGeneration } = registration.owner;
    const self = s.currentDeviceId;
    const runtime = s.hostSsh;
    const lease = s.admission;
    const confirmations = s.targetedConfirmations;
    if (!owner || !self || !lease || !runtime || !confirmations?.assertEndorsed || tickets.size >= 128) denied();
    confirmations.assertEndorsed(registration);
    const controller = new AbortController();
    const signal = AbortSignal.any([registration.signal, stream.signal, controller.signal]);
    const writable = captureHostTaskWriteAdmission(s.taskWriteAdmission, { owner: registration.owner, signal });
    const check = () => {
      writable();
      stream.assertCurrent();
      lease.assertCurrent();
      if (s.currentDeviceId !== self || s.admission !== lease || s.hostSsh !== runtime ||
          s.targetedConfirmations !== confirmations) denied();
      confirmations.assertEndorsed?.(registration);
    };
    check();
    const authority = s.captureDeviceAuthority(deviceId, 'read', check);
    if (!authority) denied();
    const file = ownerScopedPath(s.profileDir, owner, 'ssh-device-access.json');
    const version = revision(file);
    const assertCurrent = () => {
      check();
      authority.check();
      authority.assertDeliveryCurrent();
      if (revision(file) !== version) denied();
    };
    const assertRegistrationCurrent = () => {
      if (revision(file) !== version) denied();
    };
    const source: TerminalSource = {
      owner, ownerGeneration, document: registration, signal, assertCurrent, self, profile: s.profileDir,
      lease: { profile: lease.profile, assertCurrent, signal }, ssh: runtime.pool,
      holdGeneration: s.taskWriteAdmission.profileHoldGeneration(),
    };
    const ticket = randomUUID();
    let destination: ReturnType<typeof caller>['registration'] | undefined;
    let generation: number | undefined;
    let handoff: ReturnType<typeof createTerminalDocumentHandoff> | undefined;
    let windowSpec: {
      document: ReturnType<typeof caller>['registration'];
      generation: number;
      stream: ReturnType<typeof caller>['stream'];
      signal: AbortSignal;
    } | undefined;
    let detached = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let starting = false;
    let alias: string | undefined;
    const clearGrace = () => {
      if (!graceTimer) return;
      clearTimeout(graceTimer);
      graceTimer = null;
    };
    const retire = () => {
      clearGrace();
      detached = false;
      windowSpec = undefined;
      tickets.delete(ticket);
      if (destination && active.get(destination)?.ticket === ticket) active.delete(destination);
      destination = undefined;
      controller.abort();
      handoff?.dispose();
    };
    const stop = s.ownerBoundary.onStop(retire);
    const unhold = s.profileHolds.subscribe(retire);
    const timer = setTimeout(retire, 60_000);
    timer.unref();
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      stop();
      unhold();
      retire();
    }, { once: true });
    const refresh = async () => {
      assertCurrent();
      const data = await readSshDeviceAccessRecord(file);
      assertCurrent();
      const record = data.record?.targets[deviceId];
      if (!record?.hostAdded || !record.alias || record.userDeleted || record.status !== 'ready' ||
          record.needsUpdateVersion || (alias && alias !== record.alias)) denied();
      return alias = record.alias;
    };
    const bindDocument = (
      doc: ReturnType<typeof caller>['registration'], output: ReturnType<typeof caller>['stream'], epoch: number,
    ) => {
      const docSignal = AbortSignal.any([doc.signal, output.signal]);
      docSignal.throwIfAborted();
      windowSpec = { document: doc, generation: epoch, stream: output, signal: docSignal };
      docSignal.addEventListener('abort', () => {
        if (destination !== doc || detached) return;
        detached = true;
        if (active.get(doc)?.ticket === ticket) active.delete(doc);
        clearGrace();
        const timer = setTimeout(() => {
          if (destination === doc && detached) retire();
        }, graceMs);
        if (typeof (timer as { unref?: () => void }).unref === 'function') timer.unref();
        graceTimer = timer;
      }, { once: true, signal });
      return docSignal;
    };
    const session = {
      ticket, retire,
      async prepare() {
        try {
          await resolveTerminalTarget({ deviceId, name }, self, refresh, assertCurrent);
          origin.assertCurrent();
          assertCurrent();
          tickets.set(ticket, session);
          return ticket;
        } catch (error) { retire(); throw error; }
      },
      async start(target: ReturnType<typeof caller>, epoch: number, cols: unknown, rows: unknown, tmuxRetain?: boolean) {
        const doc = target.registration;
        if (starting || doc === registration || doc.document === registration.document ||
            target.stream.streamId !== stream.streamId) denied();
        if (destination) {
          if (doc.owner.dataOwnerId !== owner || doc.owner.ownerGeneration !== ownerGeneration) {
            retire();
            denied();
          }
          if (destination === doc) {
            if (generation !== epoch || detached) {
              retire();
              denied();
            }
          } else if (!detached) {
            denied();
          } else if (generation !== epoch) {
            retire();
            denied();
          }
        } else if (doc.owner.dataOwnerId !== owner || doc.owner.ownerGeneration !== ownerGeneration) {
          denied();
        }
        starting = true;
        try {
          assertCurrent();
          if (!handoff) {
            clearTimeout(timer);
            destination = doc;
            generation = epoch;
            active.get(doc)?.retire();
            active.set(doc, session);
            bindDocument(doc, target.stream, epoch);
            handoff = createTerminalDocumentHandoff({
              current: sender => sender === registration ? source : null,
              registration: id => id === deviceId && alias ? {
                deviceId, alias, hostId: alias, state: 'ready', signal, assertCurrent: assertRegistrationCurrent,
              } : null,
              refresh: async () => { await refresh(); },
              windows: { async handoff() {
                const spec = windowSpec ?? denied();
                return { owner, ownerGeneration, deviceId, document: spec.document, generation: spec.generation,
                  signal: spec.signal, assertCurrent: () => spec.stream.assertCurrent(),
                  deliver: event => spec.stream.deliver(event) };
              } },
              executor: createDeviceTerminalExecutor, spawn,
              recoveryGraceMs: graceMs,
            });
            await handoff.open(registration, { deviceId, name });
          } else if (destination !== doc) {
            const previous = destination;
            if (previous && active.get(previous)?.ticket === ticket) active.delete(previous);
            destination = doc;
            generation = epoch;
            detached = false;
            clearGrace();
            active.get(doc)?.retire();
            active.set(doc, session);
            bindDocument(doc, target.stream, epoch);
          }
          target.assertCurrent();
          const instance = await handoff.start(doc, epoch, cols, rows, tmuxRetain);
          target.assertCurrent();
          assertCurrent();
          return instance;
        } catch (error) { retire(); throw error; } finally { starting = false; }
      },
      input(doc: object) {
        if (doc !== destination || !handoff || starting || detached) denied();
        try { assertCurrent(); } catch (error) { retire(); throw error; }
        return handoff;
      },
      stop(target: ReturnType<typeof caller>, epoch: number) {
        if (target.registration.owner.dataOwnerId !== owner ||
            target.registration.owner.ownerGeneration !== ownerGeneration) denied();
        if (generation !== undefined && generation !== epoch) denied();
        retire();
      },
    };
    return session;
  }

  return (channel: string, args: readonly unknown[], request: HostIpcHandlerContext) => {
    const target = caller(request);
    const [first, second, third, fourth, fifth] = args;
    if (channel === 'device-terminal:open') {
      if (!first || typeof first !== 'object' || !('deviceId' in first) || typeof first.deviceId !== 'string' ||
          !('name' in first) || typeof first.name !== 'string') denied();
      return reserve(target, first.deviceId, first.name).prepare();
    }
    if (channel === 'device-terminal:start') {
      if (typeof first !== 'string' || typeof second !== 'number') denied();
      return (tickets.get(first) ?? denied()).start(target, second, third, fourth, fifth === true);
    }
    if (channel === 'device-terminal:stop') {
      if (typeof first !== 'string' || typeof second !== 'number') denied();
      (tickets.get(first) ?? denied()).stop(target, second);
      return;
    }
    if (typeof first !== 'number' || typeof second !== 'string') denied();
    const doc = target.registration;
    const handoff = (active.get(doc) ?? denied()).input(doc);
    if (channel === 'device-terminal:write') return handoff.write(doc, first, second, third);
    if (channel === 'device-terminal:resize') return handoff.resize(doc, first, second, third, fourth);
    return denied();
  };
}
