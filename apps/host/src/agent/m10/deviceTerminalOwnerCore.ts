import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { readSshDeviceAccessRecord } from '../../../../desktop/src/main/ssh-access/sshDeviceAccessRecord.js';
import { resolveTerminalTarget } from '../../../../desktop/src/main/device-terminal-window/deviceTerminalCommandsCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { defaultPtySpawn } from '../../../../desktop/src/main/terminal/ptyFactory.js';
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

export function createDeviceTerminalOwner(s: TerminalServices, spawn = defaultPtySpawn, streamFor = terminalStream) {
  const tickets = new Map<string, ReturnType<typeof reserve>>();
  const active = new WeakMap<object, ReturnType<typeof reserve>>();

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
    const source: TerminalSource = {
      owner, ownerGeneration, document: registration, signal, assertCurrent, self, profile: s.profileDir,
      lease: { profile: lease.profile, assertCurrent, signal }, ssh: runtime.pool,
      holdGeneration: s.taskWriteAdmission.profileHoldGeneration(),
    };
    const ticket = randomUUID();
    let destination: ReturnType<typeof caller>['registration'] | undefined;
    let generation: number | undefined;
    let handoff: ReturnType<typeof createTerminalDocumentHandoff> | undefined;
    let starting = false;
    let alias: string | undefined;
    const retire = () => {
      tickets.delete(ticket);
      if (destination && active.get(destination)?.ticket === ticket) active.delete(destination);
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
      async start(target: ReturnType<typeof caller>, epoch: number, cols: unknown, rows: unknown) {
        const doc = target.registration;
        if (starting || doc === registration || doc.document === registration.document ||
            target.stream.streamId !== stream.streamId || doc.owner.dataOwnerId !== owner ||
            doc.owner.ownerGeneration !== ownerGeneration || (destination && (destination !== doc || generation !== epoch))) denied();
        starting = true;
        try {
          assertCurrent();
          if (!handoff) {
            clearTimeout(timer);
            destination = doc;
            generation = epoch;
            active.get(doc)?.retire();
            active.set(doc, session);
            const output = target.stream;
            const closed = AbortSignal.any([doc.signal, output.signal]);
            closed.throwIfAborted();
            closed.addEventListener('abort', retire, { once: true, signal });
            handoff = createTerminalDocumentHandoff({
              current: sender => sender === registration ? source : null,
              registration: id => id === deviceId && alias ? {
                deviceId, alias, hostId: alias, state: 'ready', signal, assertCurrent,
              } : null,
              refresh: async () => { await refresh(); },
              windows: { async handoff() {
                return { owner, ownerGeneration, deviceId, document: doc, generation: epoch, signal: closed,
                  assertCurrent: output.assertCurrent, deliver: output.deliver };
              } },
              executor: createDeviceTerminalExecutor, spawn,
            });
            await handoff.open(registration, { deviceId, name });
          }
          target.assertCurrent();
          const instance = await handoff.start(doc, epoch, cols, rows);
          target.assertCurrent();
          assertCurrent();
          return instance;
        } catch (error) { retire(); throw error; } finally { starting = false; }
      },
      input(doc: object) {
        if (doc !== destination || !handoff || starting) denied();
        try { assertCurrent(); } catch (error) { retire(); throw error; }
        return handoff;
      },
    };
    return session;
  }

  return (channel: string, args: readonly unknown[], request: HostIpcHandlerContext) => {
    const target = caller(request);
    const [first, second, third, fourth] = args;
    if (channel === 'device-terminal:open') {
      if (!first || typeof first !== 'object' || !('deviceId' in first) || typeof first.deviceId !== 'string' ||
          !('name' in first) || typeof first.name !== 'string') denied();
      return reserve(target, first.deviceId, first.name).prepare();
    }
    if (channel === 'device-terminal:start') {
      if (typeof first !== 'string' || typeof second !== 'number') denied();
      return (tickets.get(first) ?? denied()).start(target, second, third, fourth);
    }
    if (typeof first !== 'number' || typeof second !== 'string') denied();
    const doc = target.registration;
    const handoff = (active.get(doc) ?? denied()).input(doc);
    if (channel === 'device-terminal:write') return handoff.write(doc, first, second, third);
    if (channel === 'device-terminal:resize') return handoff.resize(doc, first, second, third, fourth);
    return denied();
  };
}
