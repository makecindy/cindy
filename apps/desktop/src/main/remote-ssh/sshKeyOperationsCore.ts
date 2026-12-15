import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readWindowsDesktopProcessIdentityNative } from '../desktopProcessIdentity.js';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import type { addKeyToAgent, generateNewKey, listLocalSshKeys } from './ssh-keys.js';
import fs from 'node:fs';
import path from 'node:path';
import { captureKeyDirectory, captureSshLocalFile, comparableSshPath, changedSshSelection as changed } from './sshLocalFileCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const SSH_PUBLIC_KEY_MAX_BYTES = 4096;

export function captureSshKeySelection(directory: string, pubkeyPath: string) {
  if (!path.isAbsolute(pubkeyPath) || comparableSshPath(path.dirname(pubkeyPath)) !== comparableSshPath(directory) ||
      !comparableSshPath(pubkeyPath).endsWith('.pub') || path.basename(pubkeyPath) === '.pub') changed();
  const privateKeyPath = pubkeyPath.slice(0, -4);
  const publicFile = captureSshLocalFile(pubkeyPath);
  const privateFile = captureSshLocalFile(privateKeyPath);
  const check = () => { publicFile.check(); privateFile.check(); };
  const admit = (checkCaller: () => void) => { checkCaller(); check(); };
  async function read(checkCaller: () => void) {
    const bytes = await publicFile.read(SSH_PUBLIC_KEY_MAX_BYTES, () => admit(checkCaller));
    admit(checkCaller);
    return bytes.toString('utf8').trim();
  }
  return {
    check, pubkeyPath, privateKeyPath, read,
    async readForList(checkCaller: () => void) {
      if (publicFile.size <= BigInt(SSH_PUBLIC_KEY_MAX_BYTES)) return read(checkCaller);
      await publicFile.verifyReadable(() => admit(checkCaller));
      admit(checkCaller);
      return null;
    },
  };
}

export type SshKeySelection = ReturnType<typeof captureSshKeySelection>;

function windowsAgentIdentity(address: string): string {
  const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
  const ffi: { load(name: string): { func(signature: string): (...args: unknown[]) => number | bigint } } =
    createRequire(filename)('koffi');
  const kernel = ffi.load('kernel32.dll');
  const open = kernel.func('intptr_t CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)');
  const query = kernel.func('int GetNamedPipeServerProcessId(intptr_t, void *)');
  const close = kernel.func('int CloseHandle(intptr_t)');
  const handle = open(address, 0, 3, null, 3, 0x00110000, 0);
  if (BigInt(handle) === -1n) changed();
  try {
    const buffer = Buffer.alloc(4);
    if (!Number(query(handle, buffer))) changed();
    const pid = buffer.readUInt32LE();
    const result = readWindowsDesktopProcessIdentityNative(pid);
    if (result.status !== 'ok') changed();
    return JSON.stringify([pid, result.identity.startedAtMs, comparableSshPath(result.identity.executablePath)]);
  } finally { close(handle); }
}

const linuxOpenPath = 0o10000000;
const agentDescriptors = new FinalizationRegistry<number>(fd => fs.closeSync(fd));

function unixAgentIdentity(info: fs.BigIntStats) {
  if (!info.isSocket() || info.ino === 0n || info.nlink === 0n || info.ctimeNs <= 0n) changed();
  return [info.dev, info.ino, info.birthtimeNs, info.ctimeNs].join(':');
}

export function captureSshAgentSession(socket: () => string | undefined,
  platform = process.platform, pipeIdentity = windowsAgentIdentity) {
  const addressOf = () => socket() || (platform === 'win32' ? String.raw`\\.\pipe\openssh-ssh-agent` : undefined);
  const address = addressOf();
  if (!address) return () => changed();
  let pinned: number | undefined;
  const inspect = () => {
    if (addressOf() !== address) changed();
    if (platform === 'win32' && /^\\\\\.\\pipe\\[\w.-]+$/i.test(address)) return pipeIdentity(address);
    if (platform === 'win32' || !path.isAbsolute(address)) changed();
    const identity = unixAgentIdentity(fs.statSync(address, { bigint: true }));
    if (pinned !== undefined && unixAgentIdentity(fs.fstatSync(pinned, { bigint: true })) !== identity) changed();
    return [identity, fs.realpathSync.native(address)].join(':');
  };
  let initial: string;
  let valid = true;
  const release = () => {
    valid = false;
    if (pinned !== undefined) {
      agentDescriptors.unregister(check);
      fs.closeSync(pinned);
      pinned = undefined;
    }
  };
  function check() {
    if (!valid) changed();
    try { if (inspect() === initial) return; } catch {}
    release();
    changed();
  }
  try {
    if (platform === 'linux' && path.isAbsolute(address)) pinned = fs.openSync(address, linuxOpenPath);
    initial = inspect();
    if (pinned !== undefined) agentDescriptors.register(check, pinned, check);
  } catch { release(); }
  return Object.assign(check, { release });
}

interface KeyPorts {
  directory: string;
  captureAgent(): () => void;
  list: typeof listLocalSshKeys;
  generate: typeof generateNewKey;
  load: typeof addKeyToAgent;
}

export function createSshKeyOperations(ports: KeyPorts) {
  const selections = new WeakMap<object, Map<string, { key: SshKeySelection; agent: () => void; scope: () => void }>>();
  function get(document: object, pathname: string, check: () => void) {
    check();
    const selected = selections.get(document)?.get(comparableSshPath(pathname));
    if (!selected) changed();
    selected.scope();
    selected.key.check();
    return selected;
  }
  return {
    async list(document: object, check: () => void, scope = check) {
      check();
      const agent = ports.captureAgent();
      const next = new Map<string, { key: SshKeySelection; agent: () => void; scope: () => void }>();
      const keys = await ports.list({ directory: ports.directory, check, agentCurrent: agent, selected(key) {
        next.set(comparableSshPath(key.pubkeyPath), { key, agent, scope });
      } });
      check();
      selections.set(document, next);
      return { keys };
    },
    read(document: object, pubkeyPath: string, check: () => void) {
      const { key, scope } = get(document, pubkeyPath, check);
      return key.read(() => { check(); scope(); });
    },
    checkPublic(document: object, pubkeyPath: string, check: () => void) {
      return get(document, pubkeyPath, check).key.pubkeyPath;
    },
    async load(document: object, input: Parameters<typeof addKeyToAgent>[0], check: () => void) {
      const { key, agent, scope } = get(document, input.privateKeyPath + '.pub', check);
      const dispatch = () => { check(); scope(); key.check(); agent(); };
      dispatch();
      const result = await ports.load({ ...input, privateKeyPath: key.privateKeyPath }, dispatch);
      dispatch();
      return { result: { ...result, stderr: '' } };
    },
    async generate(document: object, input: Parameters<typeof generateNewKey>[0], check: () => void, scope = check) {
      check();
      const home = captureKeyDirectory(path.dirname(ports.directory));
      const agent = ports.captureAgent();
      home();
      if (!fs.lstatSync(ports.directory, { bigint: true, throwIfNoEntry: false })) {
        await fs.promises.mkdir(ports.directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
        check();
        home();
      }
      const directory = captureKeyDirectory(ports.directory);
      const admitted = () => { check(); home(); directory(); };
      admitted();
      const lock = path.join(directory.physical, '.cindy-key-generation.lock');
      const receipt = await withSecurityBoundaryLock(lock, { label: 'ssh-key-generation', waitMs: 12_000, beforeAttempt: admitted }, async status => {
        if (!status.held) throwIpcError('PRECONDITION_FAILED', 'SSH key generation is busy');
        admitted();
        const generated = await ports.generate(input, admitted, directory.physical);
        admitted();
        if (comparableSshPath(fs.realpathSync.native(path.dirname(generated.pubkeyPath))) !== comparableSshPath(directory.physical) ||
            generated.pubkeyPath !== generated.privateKeyPath + '.pub') changed();
        const pubkeyPath = path.join(ports.directory, path.basename(generated.pubkeyPath));
        const key = captureSshKeySelection(ports.directory, pubkeyPath);
        const result = { ...generated, pubkeyPath, privateKeyPath: key.privateKeyPath };
        const keys = selections.get(document) ?? new Map();
        keys.set(comparableSshPath(key.pubkeyPath), { key, agent, scope });
        selections.set(document, keys);
        try {
          const dispatch = () => { admitted(); key.check(); agent(); };
          dispatch();
          const loaded = await ports.load({ privateKeyPath: key.privateKeyPath, passphrase: input.passphrase }, dispatch);
          check();
          return { result, agentLoaded: loaded.success, agentErrorHint: loaded.errorHint, agentFailureReason: loaded.failureReason };
        } catch {
          check();
          return { result, agentLoaded: false, agentErrorHint: 'SSH agent or key changed', agentFailureReason: 'agent_unavailable' as const };
        }
      });
      check();
      return receipt;
    },
  };
}
