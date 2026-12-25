import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
  hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostAssemblyContext, type HostFamilyAssembly } from '../assembly/context.js';
import { createHostReplyScopes } from '../assembly/manifest.js';
import { createSessionControlAdmission } from '../assembly/wiring/services.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from './cleanup.mjs';

const DRIZZLE_DIR = fileURLToPath(new URL('../../../desktop/drizzle/', import.meta.url));

export async function createD4ProfileOccupancy(context: TestContext, prefix: string, isHeld: () => boolean) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previousAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previousAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousAppData;
  });
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'prior');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  const occupancy = await admitHostProfile(profile, DRIZZLE_DIR, {
    target: profile,
    importSource,
    assertCurrent() {},
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, isHeld);
  t.after(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  return { t, root, profile, occupancy, lease };
}

export async function startD4WindowIpcServer<TFamily extends keyof typeof HOST_IPC_FAMILIES>(options: {
  t: TestContext;
  instanceId: string;
  family: TFamily;
  assembly: HostFamilyAssembly;
  lease: NonNullable<Awaited<ReturnType<typeof admitHostProfile>>['admission']>;
  profile: string;
  events?: ReturnType<typeof createEventHub>;
  isHeld: () => boolean;
  isBoundaryPending: () => boolean;
  profileHoldGeneration: () => number;
  assertWritable: () => void;
  subscribeInvalidation?: (listener: () => void) => () => void;
  serverHooks?: Record<string, unknown>;
  extraSources: (helpers: {
    captureDocument: (ctx: Parameters<ReturnType<typeof createHostConfirmations>['captureDocument']>[0]) => ReturnType<ReturnType<typeof createHostConfirmations>['captureDocument']>;
    confirmations: ReturnType<typeof createHostConfirmations>;
  }) => Record<string, unknown>;
}) {
  const { t, instanceId, family, assembly, lease, profile } = options;
  const events = options.events ?? createEventHub();
  const readOwnerStamp = () => getActiveDataOwnerPushStamp();
  const sessionControlAdmission = createSessionControlAdmission(
    lease,
    () => (options.isBoundaryPending() ? null : readOwnerStamp()),
    options.subscribeInvalidation ?? (() => () => {}),
  );
  t.after(() => sessionControlAdmission?.dispose());
  const confirmations = createHostConfirmations({ current: () => !options.isBoundaryPending() });
  t.after(() => confirmations.close());
  const captureDocument = (ctx: Parameters<typeof confirmations.captureDocument>[0]) => {
    const activeLease = sessionControlAdmission?.current();
    return activeLease && !options.isHeld() ? confirmations.captureDocument(ctx, readOwnerStamp, activeLease) : null;
  };
  const authority = {
    readOwnerStamp,
    isOwnerBoundaryPending: options.isBoundaryPending,
    profileHoldGeneration: options.profileHoldGeneration,
    assertWritable: options.assertWritable,
  };
  const assemblyCtx = createHostAssemblyContext({
    admission: lease,
    profileDir: profile,
    profile: {} as never,
    runtime: { get owner() { return readOwnerStamp().dataOwnerId; } },
    eventHub: events,
    assertWritable: options.assertWritable,
    localDbAdmission: authority,
    profileHoldGeneration: options.profileHoldGeneration,
    getGhostsIpcService: () => null,
    ...options.extraSources({ captureDocument, confirmations }),
  } as never, [assembly]);
  const entries = HOST_IPC_FAMILIES[family];
  const replyScopes = createHostReplyScopes(assemblyCtx, [assembly], [], { [family]: entries });
  const route = createHostIpcRoute({
    instanceId,
    entries,
    readOwnerStamp,
    isOwnerBoundaryPending: options.isBoundaryPending,
    assertWritable: options.assertWritable,
    captureReplyScope: replyScopes,
    bindings: assembly.bind(assemblyCtx),
  });
  const token = randomUUID();
  const server = createHostServer({
    instanceId,
    token,
    events,
    ipcRoute: route,
    readSessionOwnerStamp: readOwnerStamp,
    isOwnerReady: () => !options.isBoundaryPending() && readOwnerStamp().dataOwnerId !== null,
    ...(options.serverHooks ?? {}),
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, {
        registerDocument(document: string, deliver: () => boolean) {
          const handle = register(document, readOwnerStamp(), deliver);
          if (handle) documents.set(document, handle);
          return handle;
        },
      });
    },
  });
  const documents = new Map<string, { resolve(kind: 'confirm', requestId: string, approved: boolean): boolean }>();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function openWindow(window: { approve?: () => boolean } = {}) {
    const streamId = randomUUID();
    const documentId = randomUUID();
    const owner = readOwnerStamp();
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': streamId,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(baseUrl + '/events' + query, { headers, signal }),
      onState(status) { if (status.status === 'connected') ready.resolve(); },
      onEvent(event) {
        if (!window.approve || event.type !== 'plugin_push' || event.channel !== 'ghosts:confirm-request') return;
        const requestId = (event.payload as { requestId?: string } | undefined)?.requestId;
        if (!requestId) return;
        const approved = window.approve();
        queueMicrotask(() => documents.get(documentId)?.resolve('confirm', requestId, approved));
      },
      onError: ready.reject,
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await fetch(baseUrl + hostIpcPath(DOCUMENT_LIFETIME_CONTROL), {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId },
      body: JSON.stringify({ owner, operation: 'open', born: Date.now() }),
    });
    assert.equal(opened.status, 200);
    const { result: documentTicket } = await opened.json() as { result: string };
    async function invoke<TResult = unknown>(channel: string, args: unknown[]) {
      const entry = entries.find(item => item.channel === channel)!;
      const response = await fetch(baseUrl + hostIpcPath(channel), {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: documentId,
          [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
        },
        body: JSON.stringify({ args, owner: readOwnerStamp(), documentTicket }),
      });
      return {
        status: response.status,
        body: await response.json() as { ok: boolean; result?: TResult; error?: { code: string } },
      };
    }
    return { streamId, documentId, documentTicket, invoke, close: () => stream.stop() };
  }

  return { authority, confirmations, captureDocument, assemblyCtx, openWindow, baseUrl, token };
}
