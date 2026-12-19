import { matchesHostIpcOwnerStamp, type HostIpcEntry, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ModelPageConnection } from '../../shared/officialModelPaging.js';
import type { createSshKeyOperations } from '../remote-ssh/sshKeyOperationsCore.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { createSshKeyActionCore, type SshKeyAction, type SshKeyActionPorts } from './sshKeyActionCore.js';

type KeyWindow = Parameters<typeof createSshKeyActionCore>[0];
type Event = { sender: KeyWindow; senderFrame: KeyWindow['mainFrame'] | null };
type Caller = { id: string; signal: AbortSignal };
type Keys = SshKeyActionPorts['keys'];

const generateChannel = 'maker:remote-ssh:generate-key';
const loadChannel = 'maker:remote-ssh:add-key-to-agent';
const requestPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isSshKeyAction(channel: string) {
  return channel === generateChannel || channel === loadChannel;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'SSH keys require the original window');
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
  const pending = new WeakSet<AbortSignal>();
  return async (event: E, entry: HostIpcEntry, args: readonly unknown[], caller: Caller) => {
    if (!isSshKeyAction(entry.channel) || args.length > 1 || !ports.trusted(event)) deny();
    const action: SshKeyAction = entry.channel === generateChannel ? 'generate' : 'load';
    const input = readInput(action, args[0]);
    const stream = ports.connection();
    const stamp = ports.owner();
    const { sender, senderFrame: frame } = event;
    if (!stream || !stamp?.dataOwnerId || !frame || sender.mainFrame !== frame || pending.has(caller.signal)) deny();
    const owner = { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
    const signal = AbortSignal.any([caller.signal, stream.signal]);
    const current = () => !signal.aborted && !sender.isDestroyed() && !frame.detached && sender.mainFrame === frame &&
      ports.trusted(event) && stream === ports.connection() && matchesHostIpcOwnerStamp(stream.owner, owner) &&
      matchesHostIpcOwnerStamp(ports.owner(), owner);
    const check = () => { if (!current()) deny(); };
    const host = async (step: Record<string, string>, field?: 'begun' | 'settled') => {
      check();
      const reply = requireObject(await ports.invoke(entry, [{}, step], step.phase === 'offer' ? caller : { id: caller.id, signal }));
      check();
      const requestId = requireString(reply.requestId, 'requestId');
      if (!requestPattern.test(requestId) || (step.requestId !== undefined && requestId !== step.requestId) ||
          Object.keys(reply).length !== (field ? 2 : 1) || (field && reply[field] !== true)) deny();
      return requestId;
    };
    pending.add(caller.signal);
    let core: ReturnType<typeof createSshKeyActionCore> | undefined;
    let open: string | undefined;
    try {
      const requestId = open = await host({ phase: 'offer' });
      let begun: Promise<string> | undefined;
      const begin = () => begun ??= host({ phase: 'begin', requestId }, 'begun');
      const keys: Keys = {
        ...ports.keys,
        async generate(request, admitted, directory) {
          await begin();
          admitted?.();
          return ports.keys.generate(request, admitted, directory);
        },
        async load(request, dispatch) {
          await begin();
          dispatch?.();
          return ports.keys.load(request, dispatch);
        },
      };
      core = createSshKeyActionCore(sender, {
        document: caller.id, signal: stream.signal,
        registration: { signal, assertCurrent: check },
        owner: () => {
          check();
          return owner;
        },
        assertAuthorized: check,
        assertWritable: check,
        captureSessionIdentity() {
          const session = ports.session();
          if (!session) deny();
          return () => { if (ports.session() !== session) deny(); };
        },
        captureAgent: ports.captureAgent, createOperations: ports.createOperations, keys,
      });
      const grant = core.issue(event, { requestId, action });
      let receipt: Awaited<ReturnType<typeof core.generate>> | Awaited<ReturnType<typeof core.load>>;
      if (action === 'generate') receipt = await core.generate(event, grant, input as Parameters<typeof core.generate>[2]);
      else {
        await core.list(event);
        receipt = await core.load(event, grant, input as Parameters<typeof core.load>[2]);
      }
      open = undefined;
      try {
        await host({ phase: 'settle', requestId }, 'settled');
      } catch {
        throw createIpcError('RESULT_UNKNOWN', 'The SSH key action may have finished; refresh the key list before trying again');
      }
      core.acknowledge(event, { ack: receipt.ack, requestId, action });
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
      if (open) await host({ phase: 'settle', requestId: open }, 'settled').catch(() => undefined);
      throw error;
    } finally {
      core?.retire();
      pending.delete(caller.signal);
    }
  };
}
