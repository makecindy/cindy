import readline from 'node:readline';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { assembleHostRelayHost } from '../assembly/self-hosted-relay-host.js';
import { createRequestDocumentRegistry } from '../assembly/request-document.js';

const [profileDir, owner] = process.argv.slice(2);
if (!profileDir || !owner) throw new Error('usage: self-hosted-relay-host-takeover-child <profile> <owner>');
const send = (event: Record<string, unknown>) => process.stdout.write(JSON.stringify(event) + '\n');

const stamp: HostIpcOwnerStamp = { dataOwnerId: owner, ownerGeneration: 1 };
const registry = createRequestDocumentRegistry();
const host = assembleHostRelayHost({
  profileDir,
  owner,
  admission: {
    readOwnerStamp: () => stamp,
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => 1,
    isHeldForDesktop: () => false,
    captureDocument: ctx => registry.capture(ctx, () => stamp, { assertCurrent() {} }),
  },
});
const registration = { connection: Symbol('host-child-window'), document: 'host-child-window', owner: { ...stamp },
  signal: new AbortController().signal };

function request(): HostIpcHandlerContext {
  const ctx = {
    caller: 'local', callerDocument: registration.document, owner: { ...stamp }, signal: new AbortController().signal,
    assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {},
  } as unknown as HostIpcHandlerContext;
  registry.bindAuthenticatedRequest(ctx, registration);
  return ctx;
}

send({ event: 'ready', instance: host.instance });
readline.createInterface({ input: process.stdin }).on('line', line => {
  if (line.startsWith('takeover ')) {
    void host.takeOver(request(), JSON.parse(line.slice('takeover '.length)), { port: 0 }).then(result => {
      send(result.status === 'running'
        ? { event: 'takeover', status: 'running', port: result.server.port, handoverId: result.lease.handoverId }
        : { event: 'takeover', status: result.status });
    });
  }
});
