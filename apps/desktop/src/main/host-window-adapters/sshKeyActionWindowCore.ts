import { matchesHostIpcOwnerStamp, type HostIpcEntry, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ModelPageConnection } from '../../shared/officialModelPaging.js';
import type { createSshKeyOperations, SshKeySelection } from '../remote-ssh/sshKeyOperationsCore.js';
import { comparableSshPath } from '../remote-ssh/sshLocalFileCore.js';
import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { createSshKeyActionCore, type SshKeyAction, type SshKeyActionPorts } from './sshKeyActionCore.js';

type KeyWindow = Parameters<typeof createSshKeyActionCore>[0];
type Event = { sender: KeyWindow; senderFrame: KeyWindow['mainFrame'] | null };
type Caller = { id: string; signal: AbortSignal };
type Keys = SshKeyActionPorts['keys'];
type Owner = { readonly dataOwnerId: string; readonly ownerGeneration: number };
type RunHooks = { begin(): Promise<string>; markDispatched(): void };
type GenerateFn = (
  input: Parameters<Keys['generate']>[0],
  admitted?: Parameters<Keys['generate']>[1],
  directory?: Parameters<Keys['generate']>[2],
  onExecuted?: () => void,
) => ReturnType<Keys['generate']>;
type LoadFn = (
  input: Parameters<Keys['load']>[0],
  dispatch?: Parameters<Keys['load']>[1],
  onExecuted?: () => void,
) => ReturnType<Keys['load']>;

const listChannel = 'maker:remote-ssh:list-local-keys';
const readPubkeyChannel = 'maker:remote-ssh:read-pubkey';
const buildInstallCmdChannel = 'maker:remote-ssh:build-install-cmd';
const generateChannel = 'maker:remote-ssh:generate-key';
const loadChannel = 'maker:remote-ssh:add-key-to-agent';
const requestPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const unknownMessage = 'The SSH key action may have finished; refresh the key list before trying again';

export function isSshKeyAction(channel: string) {
  return channel === listChannel || channel === readPubkeyChannel || channel === buildInstallCmdChannel ||
    channel === generateChannel || channel === loadChannel;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'SSH keys require the original window');
}

function staleSelection(): never {
  throwIpcError('PRECONDITION_FAILED', 'SSH key list changed; refresh before trying again');
}

function passes(check: () => void) {
  try { check(); return true; } catch { return false; }
}

function optionalText(value: unknown) {
  if (value !== undefined && typeof value !== 'string') throwIpcError('INVALID_PARAMS', 'Invalid SSH key request');
  return value;
}

function readInput(action: SshKeyAction, raw: unknown) {
  const input = raw === undefined && action === 'generate' ? {} : requireObject(raw);
  const allowed = action === 'generate' ? ['name', 'comment', 'passphrase'] : ['privateKeyPath', 'passphrase'];
  if (Object.keys(input).some(key => !allowed.includes(key))) throwIpcError('INVALID_PARAMS', 'Invalid SSH key request');
  if (action === 'generate') {
    return { name: optionalText(input.name), comment: optionalText(input.comment), passphrase: optionalText(input.passphrase) };
  }
  return { privateKeyPath: requireString(input.privateKeyPath, 'privateKeyPath'), passphrase: optionalText(input.passphrase) };
}

export function createSshKeyActionWindowCore<E extends Event>(ports: {
  trusted(event: E): boolean;
  owner(): HostIpcOwnerStamp | null;
  session(): string | null;
  connection(): ModelPageConnection | undefined;
  captureAgent: SshKeyActionPorts['captureAgent'];
  createOperations: typeof createSshKeyOperations;
  keys: Keys;
  invoke(entry: HostIpcEntry, args: readonly unknown[], caller: Caller): Promise<unknown>;
}) {
  type DocumentSession = {
    readonly sender: KeyWindow;
    readonly frame: NonNullable<KeyWindow['mainFrame']>;
    readonly stream: ModelPageConnection;
    readonly document: string;
    readonly owner: Owner;
    readonly signal: AbortSignal;
    readonly hasVerifiedAgent: boolean;
    readonly core: ReturnType<typeof createSshKeyActionCore>;
    captured(): ReadonlyMap<string, SshKeySelection>;
    setEvent(event: E): void;
    setRun(run: RunHooks | undefined): void;
    matches(sender: KeyWindow, frame: KeyWindow['mainFrame'], stream: ModelPageConnection, document: string, owner: Owner): boolean;
    sessionMatches(current: string | null): boolean;
    agentHealthy(): boolean;
    assertCurrent(): void;
    retire(): void;
  };
  type DocumentState = {
    session: DocumentSession | undefined;
    listGen: number;
    writing: boolean;
  };

  const documents = new WeakMap<AbortSignal, DocumentState>();

  function getState(caller: Caller): DocumentState {
    let state = documents.get(caller.signal);
    if (!state) {
      state = { session: undefined, listGen: 0, writing: false };
      documents.set(caller.signal, state);
      const target = state;
      caller.signal.addEventListener('abort', () => {
        target.session?.retire();
        target.session = undefined;
      }, { once: true });
    }
    return state;
  }

  function createSession(
    initialEvent: E,
    stream: ModelPageConnection,
    owner: Owner,
    caller: Caller,
    state: DocumentState,
    initialCaptured?: ReadonlyMap<string, SshKeySelection>,
  ): DocumentSession {
    const sender = initialEvent.sender;
    const frame = initialEvent.senderFrame!;
    const signal = AbortSignal.any([caller.signal, stream.signal]);
    let activeEvent = initialEvent;
    let activeRun: RunHooks | undefined;
    let captured = new Map<string, SshKeySelection>(initialCaptured);
    let retired = false;
    let core: ReturnType<typeof createSshKeyActionCore> | undefined;
    let handle: DocumentSession | undefined;
    const sessionId = ports.session();

    const isCurrent = () => !retired && !signal.aborted && !sender.isDestroyed() && !frame.detached &&
      sender.mainFrame === frame && ports.trusted(activeEvent) && stream === ports.connection() &&
      matchesHostIpcOwnerStamp(stream.owner, owner) && matchesHostIpcOwnerStamp(ports.owner(), owner);

    const retire = () => {
      if (retired) return;
      retired = true;
      activeRun = undefined;
      signal.removeEventListener('abort', retire);
      core?.retire();
      if (handle && state.session === handle) state.session = undefined;
    };

    const check = () => {
      if (!isCurrent()) {
        retire();
        deny();
      }
    };

    check();
    const agent = ports.captureAgent();
    const hasVerifiedAgent = passes(agent);
    const keys: Keys = {
      directory: ports.keys.directory,
      async list(options) {
        const next = new Map<string, SshKeySelection>();
        const listed = await ports.keys.list(options ? {
          ...options,
          skipAgentProbe: true,
          selected(key) {
            next.set(comparableSshPath(key.pubkeyPath), key);
            options.selected(key);
          },
        } : undefined);
        captured = next;
        return listed;
      },
      async generate(request, admitted, directory) {
        const run = activeRun;
        if (!run) deny();
        await run.begin();
        admitted?.();
        return (ports.keys.generate as GenerateFn)(request, admitted, directory, run.markDispatched);
      },
      async load(request, dispatch) {
        const run = activeRun;
        if (!run) deny();
        await run.begin();
        dispatch?.();
        return (ports.keys.load as LoadFn)(request, dispatch, run.markDispatched);
      },
    };

    try {
      core = createSshKeyActionCore(sender, {
        document: caller.id,
        signal: stream.signal,
        registration: { signal, assertCurrent: check },
        owner: () => {
          check();
          return owner;
        },
        assertAuthorized: check,
        assertWritable: check,
        captureSessionIdentity() {
          if (!sessionId) deny();
          return () => { if (ports.session() !== sessionId) deny(); };
        },
        captureAgent: () => agent,
        createOperations: ports.createOperations,
        keys,
      });
    } catch (error) {
      agent.release?.();
      throw error;
    }

    const built = core;
    handle = {
      sender,
      frame,
      stream,
      document: caller.id,
      owner,
      signal,
      hasVerifiedAgent,
      core: built,
      captured: () => captured,
      setEvent(nextEvent) { activeEvent = nextEvent; },
      setRun(nextRun) { activeRun = nextRun; },
      matches(nextSender, nextFrame, nextStream, nextDocument, nextOwner) {
        return !retired && !built.registration.signal.aborted &&
          sender === nextSender && frame === nextFrame && stream === nextStream &&
          caller.id === nextDocument && matchesHostIpcOwnerStamp(owner, nextOwner);
      },
      sessionMatches(current) {
        return sessionId !== null && current === sessionId;
      },
      agentHealthy() {
        return passes(agent);
      },
      assertCurrent() {
        check();
        built.registration.assertCurrent();
      },
      retire,
    };

    built.registration.signal.addEventListener('abort', retire, { once: true });
    signal.addEventListener('abort', retire, { once: true });
    return handle;
  }

  return async (event: E, entry: HostIpcEntry, args: readonly unknown[], caller: Caller) => {
    if (!isSshKeyAction(entry.channel) || !ports.trusted(event)) deny();
    const stream = ports.connection();
    const stamp = ports.owner();
    const { sender, senderFrame: frame } = event;
    if (!stream || !stamp?.dataOwnerId || !frame || sender.mainFrame !== frame || caller.signal.aborted) deny();
    const owner: Owner = { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
    const state = getState(caller);

    if (entry.channel === readPubkeyChannel || entry.channel === buildInstallCmdChannel) {
      if (args.length !== 1) throwIpcError('INVALID_PARAMS', 'Invalid SSH key read request');
      const existing = state.session;
      if (!existing || !existing.matches(sender, frame, stream, caller.id, owner)) staleSelection();
      existing.setEvent(event);
      existing.assertCurrent();
      const input = requireObject(args[0]);
      const pubkeyPath = requireString(input.pubkeyPath, 'pubkeyPath');
      const selection = existing.captured().get(comparableSshPath(pubkeyPath));
      if (!selection) staleSelection();
      try {
        selection.check();
      } catch (error) {
        if (isIpcError(error)) throw error;
        staleSelection();
      }
      const reply = await ports.invoke(entry, args, caller);
      existing.assertCurrent();
      if (state.session !== existing) staleSelection();
      try {
        selection.check();
      } catch (error) {
        if (isIpcError(error)) throw error;
        staleSelection();
      }
      return reply;
    }

    if (entry.channel === listChannel) {
      if (args.length !== 0) throwIpcError('INVALID_PARAMS', 'Invalid SSH key list request');
      if (state.writing) throwIpcError('PRECONDITION_FAILED', 'SSH key action is already in progress');
      const gen = ++state.listGen;
      const next = createSession(event, stream, owner, caller, state);
      let hostCalled = false;
      try {
        const listed = await next.core.list(event);
        if (state.writing || state.listGen !== gen) staleSelection();
        const listedByPath = new Map(listed.keys.map(item => [comparableSshPath(item.pubkeyPath), item]));
        hostCalled = true;
        const reply = requireObject(await ports.invoke(entry, args, caller));
        next.assertCurrent();
        if (state.writing || state.listGen !== gen) staleSelection();
        if (!Array.isArray(reply.keys) || reply.keys.length !== next.captured().size) staleSelection();
        const seen = new Set<string>();
        for (const rawItem of reply.keys) {
          const item = requireObject(rawItem);
          const pubkeyPath = requireString(item.pubkeyPath, 'pubkeyPath');
          const privateKeyPath = requireString(item.privateKeyPath, 'privateKeyPath');
          const key = comparableSshPath(pubkeyPath);
          if (seen.has(key)) staleSelection();
          seen.add(key);
          const selection = next.captured().get(key);
          if (!selection || comparableSshPath(selection.privateKeyPath) !== comparableSshPath(privateKeyPath)) staleSelection();
          const localMeta = listedByPath.get(key);
          if (localMeta && localMeta.fingerprintSha256 !== (item.fingerprintSha256 ?? null)) staleSelection();
          selection.check();
        }
        for (const selection of next.captured().values()) selection.check();
        next.assertCurrent();
        if (state.writing || state.listGen !== gen) staleSelection();
        const previous = state.session;
        state.session = next;
        if (previous && previous !== next) previous.retire();
        return reply;
      } catch (error) {
        next.retire();
        if (hostCalled && state.listGen === gen && !state.writing) state.session?.retire();
        if (isIpcError(error)) throw error;
        staleSelection();
      }
    }

    if (args.length > 1 || state.writing) deny();
    const action: SshKeyAction = entry.channel === generateChannel ? 'generate' : 'load';
    const input = readInput(action, args[0]);
    const signal = AbortSignal.any([caller.signal, stream.signal]);
    const current = () => !signal.aborted && !sender.isDestroyed() && !frame.detached && sender.mainFrame === frame &&
      ports.trusted(event) && stream === ports.connection() && matchesHostIpcOwnerStamp(stream.owner, owner) &&
      matchesHostIpcOwnerStamp(ports.owner(), owner);
    const check = () => { if (!current()) deny(); };
    let dispatched = false;
    const host = async (step: Record<string, string>, field?: 'begun' | 'settled') => {
      check();
      let raw: unknown;
      try {
        raw = await ports.invoke(entry, [{}, step], step.phase === 'offer' ? caller : { id: caller.id, signal });
      } catch (error) {
        if (!dispatched && !current()) deny();
        if (!dispatched && isIpcError(error) && error.code === 'RESULT_UNKNOWN') {
          throw createIpcError('PRECONDITION_FAILED', 'The SSH key request was interrupted before running');
        }
        throw error;
      }
      check();
      const reply = requireObject(raw);
      const requestId = requireString(reply.requestId, 'requestId');
      if (!requestPattern.test(requestId) || (step.requestId !== undefined && requestId !== step.requestId) ||
          Object.keys(reply).length !== (field ? 2 : 1) || (field && reply[field] !== true)) deny();
      return requestId;
    };

    state.writing = true;
    state.listGen++;
    let session: DocumentSession | undefined;
    let createdSession = false;
    let open: string | undefined;
    try {
      const requestId = open = await host({ phase: 'offer' });
      const existing = state.session;
      const reusable = existing && existing.matches(sender, frame, stream, caller.id, owner);
      if (action === 'load') {
        if (!reusable) staleSelection();
        existing.setEvent(event);
        existing.assertCurrent();
        session = existing;
      } else if (reusable && existing.sessionMatches(ports.session()) && existing.agentHealthy()) {
        existing.setEvent(event);
        existing.assertCurrent();
        session = existing;
      } else {
        const sameSession = Boolean(reusable && existing.sessionMatches(ports.session()));
        const fresh = createSession(event, stream, owner, caller, state, sameSession ? existing!.captured() : undefined);
        if (sameSession && !existing!.hasVerifiedAgent && !fresh.hasVerifiedAgent) {
          fresh.retire();
          existing!.setEvent(event);
          existing!.assertCurrent();
          session = existing!;
        } else {
          session = fresh;
          createdSession = true;
        }
      }

      if (!session.sessionMatches(ports.session())) throwIpcError('PRECONDITION_FAILED', 'The Desktop login session changed');
      if ((action === 'load' || session.hasVerifiedAgent) && !session.agentHealthy()) {
        throwIpcError('PRECONDITION_FAILED', 'The SSH agent changed');
      }

      let begun: Promise<string> | undefined;
      session.setRun({
        begin: () => begun ??= host({ phase: 'begin', requestId }, 'begun'),
        markDispatched: () => { dispatched = true; },
      });
      const grant = session.core.issue(event, { requestId, action });
      const receipt = action === 'generate'
        ? await session.core.generate(event, grant, input as Parameters<typeof session.core.generate>[2])
        : await session.core.load(event, grant, input as Parameters<typeof session.core.load>[2]);
      open = undefined;
      await host({ phase: 'settle', requestId }, 'settled');
      session.core.acknowledge(event, { ack: receipt.ack, requestId, action });
      if (createdSession) {
        const previous = state.session;
        state.session = session;
        if (previous && previous !== session) previous.retire();
        createdSession = false;
      }
      if (receipt.action === 'generate') {
        const { privateKeyPath, pubkeyPath, pubkeyContent, fingerprintSha256 } = receipt.key;
        return {
          result: { privateKeyPath, pubkeyPath, pubkeyContent, fingerprintSha256 },
          agentLoaded: receipt.outcome === 'generated-and-loaded',
          agentErrorHint: receipt.agentErrorHint,
          agentFailureReason: receipt.agentFailureReason,
        };
      }
      return { result: { success: receipt.loaded, failureReason: receipt.failureReason, errorHint: receipt.errorHint, stderr: '' } };
    } catch (error) {
      if (open) {
        const requestId = open;
        open = undefined;
        await host({ phase: 'settle', requestId }, 'settled').catch(() => undefined);
      }
      if (dispatched) {
        session?.retire();
        if (state.session && state.session !== session) state.session.retire();
        throw createIpcError('RESULT_UNKNOWN', unknownMessage);
      }
      if (createdSession) session?.retire();
      throw error;
    } finally {
      session?.setRun(undefined);
      state.writing = false;
    }
  };
}
