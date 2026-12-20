import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createDeviceControllerOwner, type DeviceControllerPorts, type DeviceControllerBinding } from './deviceControllerOwner.js';

type Check = () => void;
export interface SshControllerLink {
  self(): string | null | undefined;
  changed(listener: () => void): () => void;
  readonly signal: AbortSignal;
  onDrain(close: () => Promise<void>): () => void;
}
export interface SshControllerSource {
  link: SshControllerLink;
  check: Check;
  create(check: Check): DeviceControllerBinding['controllerInstance'];
  ports: Omit<DeviceControllerPorts, 'binding'>;
}

let generation = 0;
function unavailable(): never {
  return throwIpcError('PRECONDITION_FAILED', 'SSH controller identity unavailable');
}

export async function waitForSshIdentity(link: SshControllerLink, document: AbortSignal, check: Check) {
  const signal = AbortSignal.any([document, link.signal, AbortSignal.timeout(10_000)]);
  const ready = Promise.withResolvers<string>();
  function inspect() {
    try {
      if (signal.aborted) unavailable();
      check();
      const id = link.self();
      if (id?.trim()) ready.resolve(id);
    } catch (error) { ready.reject(error); }
  }
  const off = link.changed(inspect);
  signal.addEventListener('abort', inspect, { once: true });
  try {
    inspect();
    const id = await ready.promise;
    check();
    if (signal.aborted || id !== link.self()) unavailable();
    return id;
  } finally {
    off();
    signal.removeEventListener('abort', inspect);
  }
}

export function createDeviceControllerLifecycleCore(source: (request: HostIpcHandlerContext) => SshControllerSource | null): HostIpcBinding {
  type Owner = Awaited<ReturnType<typeof createDeviceControllerOwner>>;
  type Slot = { link: SshControllerLink; self: string; ready: Promise<Owner>; close(): Promise<void>; current(): void };
  let active: Slot | undefined;
  const documents = new WeakMap<object, ReturnType<DeviceControllerPorts['captureDocument']>>();
  function start(s: SshControllerSource, self: string): Slot {
    const link = s.link;
    const scope = activeOwnerScopeKey();
    const epoch = ++generation;
    let closing: Promise<void> | undefined;
    const current = () => {
      if (closing || active !== slot || link.signal.aborted || self !== link.self() || activeOwnerScopeKey() !== scope)
        unavailable();
      s.check();
    };
    const ready = Promise.resolve().then(async () => {
      current();
      const binding = { profile: s.ports.directory.profileDir, ownerScope: scope, generation: epoch,
        controllerInstance: s.create(current) };
      return createDeviceControllerOwner({
        ...s.ports,
        binding() { current(); return binding; },
        captureDocument(ctx) {
          const document = documents.get(ctx);
          documents.delete(ctx);
          return document ?? null;
        },
      });
    });
    const close = () => closing ??= Promise.resolve().then(async () => {
      const owner = await ready.catch(() => null);
      await owner?.close();
      detach();
      if (active === slot) active = undefined;
    });
    const slot: Slot = { ready, link, self, current, close };
    const detach = link.onDrain(close);
    active = slot;
    void ready.catch(close);
    return slot;
  }
  return async ([input], request) => {
    const lifetime = getHostDocumentLifetime(request);
    const s = source(request) ?? unavailable();
    const doc = s.ports.captureDocument(request, getActiveDataOwnerPushStamp, { assertCurrent: s.check }) ?? unavailable();
    const signal = AbortSignal.any([doc.signal, lifetime]);
    const hold = s.ports.holdGeneration();
    const check = () => {
      doc.assertCurrent();
      if (signal.aborted || s.ports.holdGeneration() !== hold) unavailable();
      s.check();
    };
    const self = await waitForSshIdentity(s.link, signal, check);
    if (active && (active.link !== s.link || active.self !== self)) await active.close();
    check();
    if (s.link.signal.aborted || self !== s.link.self() || (active && (active.link !== s.link || active.self !== self))) unavailable();
    const slot = active ?? start(s, self);
    const owner = await slot.ready;
    check();
    slot.current();
    documents.set(request, doc);
    return owner.request(request, input);
  };
}
