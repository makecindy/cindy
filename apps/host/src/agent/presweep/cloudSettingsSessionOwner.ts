import { AsyncLocalStorage } from 'node:async_hooks';
import { CLOUD_CLIENT_CHANNELS as channel } from '../../../../desktop/src/shared/cloudSettingsChannels.js';
import { createCloudAuthorizationCallback } from '../../../../desktop/src/main/cloud-settings-client/authorizationCallback.js';
import {
  CloudClientError,
  createCloudClientHttp,
  type CloudClientIdentity,
  type CloudClientFetch,
} from '../../../../desktop/src/main/cloud-settings-client/transport.js';
import { createHostCloudSettingsOperations } from '../../assembly/cloud-settings-operations-stage5.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { hostOutbound } from '../../outbound.mjs';

export const cloudSettingsSessionChannels = Object.freeze([
  channel.cancelAuthorizations,
  channel.close,
  channel.instancePolicy,
  channel.instancePower,
  channel.instanceUpgrade,
  channel.manage,
  channel.open,
  channel.read,
  channel.receipt,
  channel.save,
] as const);

type Channel = typeof cloudSettingsSessionChannels[number];
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type KeepAlive = (refresh: () => Promise<void>) => () => void;

export interface CloudSettingsDocument {
  readonly ownerKey: string;
  readonly ownerGeneration: number;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

interface OwnerPorts {
  readonly profileDir: string;
  readonly lease: Lease | null;
  readonly lifetime: AbortSignal;
  identity(): CloudClientIdentity | null;
  outboundFetch?: CloudClientFetch;
  keepAlive?: KeepAlive;
}

function keepAlive(refresh: () => Promise<void>) {
  const timer = setInterval(() => void refresh(), 30_000);
  timer.unref();
  return () => clearInterval(timer);
}

function changed(): never {
  throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
}

export function createCloudSettingsSessionOwner(ports: OwnerPorts) {
  const { lease } = ports;
  if (!lease) changed();
  const writable = captureDomainAdmission(ports.profileDir, lease);
  const initial = ports.identity();
  if (!initial?.key || !initial.accessToken || ports.lifetime.aborted) changed();
  const { key, generation, baseUrl } = initial;
  const retired = new AbortController();
  const lifetime = AbortSignal.any([ports.lifetime, retired.signal]);
  const requests = new AsyncLocalStorage<AbortSignal | undefined>();
  const outbound = ports.outboundFetch ?? hostOutbound.outboundFetch;
  const schedule = ports.keepAlive ?? keepAlive;

  function identity() {
    try {
      if (lifetime.aborted || ports.lease !== lease) changed();
      const current = ports.identity();
      if (current?.key !== key || current.generation !== generation ||
          current.baseUrl !== baseUrl || !current.accessToken) changed();
      return current;
    } catch {
      retired.abort();
      changed();
    }
  }

  const delivery = () => {
    identity();
    try {
      if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    } catch {
      retired.abort();
      changed();
    }
  };

  const beforeWrite = (heartbeat = false) => {
    delivery();
    try {
      writable();
    } catch {
      if (heartbeat) {
        delivery();
        throw new CloudClientError('CLOUD_SETTINGS_UNAVAILABLE');
      }
      changed();
    }
  };

  const http = createCloudClientHttp({
    guardedFetch(input, init, check) {
      if (!check || !init?.signal) changed();
      const request = requests.getStore();
      const signal = AbortSignal.any(request ? [init.signal, request] : [init.signal]);
      const dispatch = () => {
        if (signal.aborted) changed();
        check();
        if (init.method !== 'GET') beforeWrite(String(input).endsWith('/heartbeat'));
      };
      dispatch();
      return outbound(input, { ...init, signal }, dispatch);
    },
  });

  const service = createHostCloudSettingsOperations({
    identity,
    lifetime,
    admission: { signal: lifetime, assertCurrent: delivery },
    http,
    keepAlive: refresh => requests.exit(() => schedule(() => requests.exit(refresh))),
    createCallback: input => requests.exit(() => {
      beforeWrite();
      return createCloudAuthorizationCallback(input);
    }),
  });

  function bind(document: CloudSettingsDocument) {
    const original = document.signal;
    const invalid = new AbortController();
    const signal = AbortSignal.any([original, invalid.signal]);
    const assertCurrent = () => {
      try {
        if (signal.aborted || document.signal !== original ||
            document.ownerKey !== key || document.ownerGeneration !== generation) changed();
        document.assertCurrent();
      } catch {
        invalid.abort();
        changed();
      }
    };
    const call = service.attach({ signal, assertCurrent });
    return { call, assertCurrent };
  }

  const calls = new WeakMap<CloudSettingsDocument, ReturnType<typeof bind>>();

  async function invoke(
    document: CloudSettingsDocument,
    name: Channel,
    payload: unknown,
    signal?: AbortSignal,
  ) {
    if (!cloudSettingsSessionChannels.includes(name)) throw new CloudClientError('CLOUD_SETTINGS_UNSUPPORTED');
    if (signal?.aborted || document.signal.aborted) changed();
    beforeWrite();
    let binding = calls.get(document);
    if (!binding) {
      binding = bind(document);
      calls.set(document, binding);
    }
    try {
      return await requests.run(signal, binding.call, name, payload);
    } finally {
      delivery();
      binding.assertCurrent();
      if (signal?.aborted) changed();
    }
  }

  return { invoke, dispose: () => retired.abort() };
}
