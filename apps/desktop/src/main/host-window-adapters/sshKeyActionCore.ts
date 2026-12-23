import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import { randomUUID } from 'node:crypto';
import { isIpcError } from '../../shared/ipc-errors.js';
import type { createSshKeyOperations } from '../remote-ssh/sshKeyOperationsCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export type SshKeyAction = 'generate' | 'load';

type CreateOperations = typeof createSshKeyOperations;
type OperationPorts = Parameters<CreateOperations>[0];

interface KeyWindow extends Pick<NodeJS.EventEmitter, 'on' | 'off'> {
  readonly id: number;
  readonly mainFrame: { readonly frameToken: string; readonly detached: boolean };
  isDestroyed(): boolean;
}

type Sender = { sender: KeyWindow; senderFrame: KeyWindow['mainFrame'] | null };
type Grant = { ticket: string; requestId: string };
type Pending = { requestId: string; action: SshKeyAction; expiresAt: number };

export interface SshKeyActionPorts {
  document: string;
  registration: { readonly signal: AbortSignal; assertCurrent(): void };
  signal: AbortSignal;
  owner(): { readonly dataOwnerId: string; readonly ownerGeneration: number };
  assertAuthorized(): void;
  assertWritable(): void;
  captureSessionIdentity?: () => () => void;
  captureAgent(): (() => void) & { release?(): void };
  createOperations: CreateOperations;
  keys: Omit<OperationPorts, 'captureAgent'>;
  now?: () => number;
  ticketMs?: number;
}

function changed(message = 'The original SSH key window changed'): never {
  return throwIpcError('PRECONDITION_FAILED', message);
}

function invalid(): never {
  return changed('The SSH key request is no longer valid');
}

function passes(check: () => void) {
  try { check(); return true; } catch { return false; }
}

function clean(text: string | null | undefined, secret: string | undefined) {
  if (!text) return null;
  return secret && text.includes(secret) ? 'The SSH agent rejected the key' : text;
}

function safe(error: unknown, fallback: string, secret: string | undefined): never {
  if (isIpcError(error) && !(secret && error.message.includes(secret))) throw error;
  return throwIpcError('INTERNAL', fallback);
}

export function createSshKeyActionCore(window: KeyWindow, ports: SshKeyActionPorts) {
  const { document, registration } = ports;
  const now = ports.now ?? Date.now;
  const ttl = ports.ticketMs ?? 60_000;
  const caller = window.id;
  const frame = window.mainFrame;
  const token = frame.frameToken;
  const owner = { ...ports.owner() };
  const lifetime = new AbortController();
  let detachWindow: (() => void) | undefined;
  const tickets = new Map<string, Pending>();
  const acks = new Map<string, Pending>();
  const generated = new WeakSet<object>();
  const selections = {};
  const session = (() => {
    try { return ports.captureSessionIdentity?.() ?? null; } catch { return null; }
  })();
  const agent = ports.captureAgent();
  const hasVerifiedAgent = passes(agent);
  const operations = ports.createOperations({ ...ports.keys, captureAgent: () => agent, async generate(input, admitted, directory) {
    const made = await ports.keys.generate(input, admitted, directory);
    generated.add(input);
    return made;
  } });
  const retire = () => {
    if (lifetime.signal.aborted) return;
    agent.release?.();
    tickets.clear();
    acks.clear();
    ports.signal.removeEventListener('abort', retire);
    registration.signal.removeEventListener('abort', retire);
    detachWindow?.();
    lifetime.abort();
  };
  function navigate(details: { isMainFrame?: boolean; isSameDocument?: boolean }, _url: string,
    inPlace?: boolean, main?: boolean) {
    if ((details.isMainFrame ?? main) && !(details.isSameDocument ?? inPlace)) retire();
  }
  function assertCurrent() {
    if (lifetime.signal.aborted) changed();
    const next = ports.owner();
    if (ports.signal.aborted || registration.signal.aborted || !document || !token || window.isDestroyed()
      || window.id !== caller || frame.detached || window.mainFrame !== frame || frame.frameToken !== token
      || next.dataOwnerId !== owner.dataOwnerId || next.ownerGeneration !== owner.ownerGeneration) {
      retire();
      changed();
    }
    registration.assertCurrent();
    ports.assertAuthorized();
  }
  function sessionCurrent() {
    assertCurrent();
    if (!session) changed('The Desktop login session cannot be verified');
    try { session(); } catch { retire(); changed('The Desktop login session changed'); }
  }
  function agentCurrent() {
    if (!passes(agent)) changed('The SSH agent changed');
  }
  function sender(event: Sender) {
    if (event.sender !== window || event.senderFrame !== frame)
      throwIpcError('PERMISSION_DENIED', 'SSH keys require the original document');
  }
  function take(map: Map<string, Pending>, id: unknown, requestId: unknown, action: SshKeyAction) {
    const pending = typeof id === 'string' ? map.get(id) : undefined;
    if (typeof id === 'string') map.delete(id);
    if (!pending || pending.requestId !== requestId || pending.action !== action || now() > pending.expiresAt) invalid();
    return pending.requestId;
  }
  function admit(event: Sender, grant: Grant, action: SshKeyAction) {
    sender(event);
    sessionCurrent();
    ports.assertWritable();
    if (action === 'load' || hasVerifiedAgent) agentCurrent();
    return take(tickets, grant?.ticket, grant?.requestId, action);
  }
  function acknowledgement(requestId: string, action: SshKeyAction) {
    sessionCurrent();
    const ack = randomUUID();
    acks.set(ack, { requestId, action, expiresAt: now() + ttl });
    return ack;
  }
  assertCurrent();
  detachWindow = subscribeWebContentsEvents(window,
    ['did-start-navigation', navigate],
    ['destroyed', retire],
    ['render-process-gone', retire],
  );
  ports.signal.addEventListener('abort', retire, { once: true });
  registration.signal.addEventListener('abort', retire, { once: true });
  return {
    registration: { caller, document, signal: lifetime.signal, assertCurrent },
    retire,
    issue(event: Sender, request: { requestId: string; action: SshKeyAction }) {
      sender(event);
      sessionCurrent();
      const requestId: unknown = request?.requestId;
      const action: unknown = request?.action;
      if (typeof requestId !== 'string' || !/^[\w.:-]{1,128}$/.test(requestId) || (action !== 'generate' && action !== 'load'))
        throwIpcError('INVALID_PARAMS', 'Unsupported SSH key request');
      const ticket = randomUUID();
      const expiresAt = now() + ttl;
      tickets.set(ticket, { requestId, action, expiresAt });
      return { ticket, requestId, action, expiresAt };
    },
    async list(event: Sender) {
      sender(event);
      assertCurrent();
      const listed = await operations.list(selections, assertCurrent);
      assertCurrent();
      return listed;
    },
    async generate(event: Sender, grant: Grant, input: { name?: string; comment?: string; passphrase?: string }) {
      const requestId = admit(event, grant, 'generate');
      const request = { name: input?.name, comment: input?.comment, passphrase: input?.passphrase };
      const secret = request.passphrase;
      const check = () => {
        sessionCurrent();
        if (generated.has(request)) return;
        ports.assertWritable();
        if (hasVerifiedAgent) agentCurrent();
      };
      let receipt: Awaited<ReturnType<typeof operations.generate>>;
      try { receipt = await operations.generate(selections, request, check, assertCurrent); }
      catch (error) { return safe(error, 'SSH key generation failed', secret); }
      const { privateKeyPath, pubkeyPath, pubkeyContent, fingerprintSha256 } = receipt.result;
      return {
        requestId, action: 'generate' as const, ack: acknowledgement(requestId, 'generate'),
        outcome: receipt.agentLoaded ? 'generated-and-loaded' as const : 'generated-load-failed' as const,
        key: { privateKeyPath, pubkeyPath, pubkeyContent, fingerprintSha256 },
        agentFailureReason: receipt.agentLoaded ? null : receipt.agentFailureReason ?? 'other',
        agentErrorHint: receipt.agentLoaded ? null : clean(receipt.agentErrorHint, secret),
      };
    },
    async load(event: Sender, grant: Grant, input: { privateKeyPath: string; passphrase?: string }) {
      const requestId = admit(event, grant, 'load');
      const secret = input?.passphrase;
      const check = () => { sessionCurrent(); ports.assertWritable(); agentCurrent(); };
      let loaded: Awaited<ReturnType<typeof operations.load>>;
      try { loaded = await operations.load(selections, { privateKeyPath: input?.privateKeyPath, passphrase: secret }, check); }
      catch (error) { return safe(error, 'Loading the SSH key failed', secret); }
      return {
        requestId, action: 'load' as const, ack: acknowledgement(requestId, 'load'),
        loaded: loaded.result.success, failureReason: loaded.result.failureReason,
        errorHint: clean(loaded.result.errorHint, secret),
      };
    },
    acknowledge(event: Sender, receipt: { ack: string; requestId: string; action: SshKeyAction }) {
      sender(event);
      sessionCurrent();
      const requestId = take(acks, receipt?.ack, receipt?.requestId, receipt?.action);
      return { requestId, action: receipt.action, acknowledged: true as const };
    },
  };
}
