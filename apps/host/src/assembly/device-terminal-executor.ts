import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import type { SshDeviceHostView } from '../../../desktop/src/shared/sshAccess.js';
import { DEVICE_TERMINAL_OUTPUT_BUFFER_BYTES } from '../../../desktop/src/shared/deviceTerminal.js';
import { isTerminalDimension, resolveTerminalTarget, resizeDeviceTerminal, startDeviceTerminal, writeDeviceTerminal } from '../../../desktop/src/main/device-terminal-window/deviceTerminalCommandsCore.js';
import { DeviceTerminalOutputBuffer } from '../../../desktop/src/main/device-terminal-window/deviceTerminalOutputBuffer.js';
import { resolveSshProgram, tmuxSessionName, type SshProgram } from '../../../desktop/src/main/device-terminal-window/sshCommand.js';
import { defaultPtySpawn, type PtySpawnFn } from '../../../desktop/src/main/terminal/ptyFactory.js';
import { PtyManager, type ExitInfo } from '../../../desktop/src/main/terminal/ptyManager.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostSshPool } from '../ssh/pool.js';

type Lifetime = {
  signal: AbortSignal;
  assertCurrent(): void;
};

type TerminalDocument = Lifetime & {
  document: object;
  owner: string;
  ownerGeneration: number;
};

type Target = Pick<SshDeviceHostView, 'deviceId' | 'alias' | 'hostId' | 'state'> & Lifetime;
type Event = { generation: number; instance: string } & ({ chunk: string } | { exit: ExitInfo });

type WindowBinding = TerminalDocument & {
  deviceId: string;
  generation: number;
  deliver(event: Event): void;
};

export interface DeviceTerminalPorts {
  selfDeviceId(): string | null;
  captureOpener(sender: object): TerminalDocument;
  captureLease(opener: TerminalDocument): Lifetime;
  captureDevice(deviceId: string): Promise<Target>;
  handoff(opener: TerminalDocument, deviceId: string): Promise<WindowBinding>;
  ssh: Pick<ReturnType<typeof createHostSshPool>, 'capturePreferenceTarget'>;
  spawn?: PtySpawnFn;
}

export interface DeviceTerminalExecutorOptions {
  outputBufferBytes?: number;
  program?: (alias: string, tmuxSession: string | null) => SshProgram | null;
}

function stale(): never {
  return throwIpcError('PRECONDITION_FAILED', 'DEVICE_TERMINAL_STALE');
}

function current(scope: Lifetime) {
  scope.signal.throwIfAborted();
  scope.assertCurrent();
}

function checkTarget(target: Target, deviceId: string) {
  current(target);
  if (target.deviceId !== deviceId || target.state !== 'ready' || !target.alias || target.hostId !== target.alias) {
    throwIpcError('PRECONDITION_FAILED', 'SSH_NOT_READY');
  }
  return target.alias;
}

class TerminalOwner extends EventEmitter {
  private closed = false;

  isDestroyed() {
    return this.closed;
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.emit('destroyed');
  }
}

type Instance = {
  id: string;
  owner: TerminalOwner;
  manager: PtyManager<TerminalOwner>;
  cols: number;
  rows: number;
};

type Binding = {
  opener: TerminalDocument;
  window: WindowBinding;
  windowGeneration: number;
  lease: Lifetime;
  device: Target;
  deviceId: string;
  alias: string;
  checkConfig(): void;
  generation: number;
  startSequence: number;
  run?: Instance;
  buffer: DeviceTerminalOutputBuffer;
  detached: boolean;
  onWindowAbort: () => void;
  detach(): void;
};

export function createDeviceTerminalExecutor(ports: DeviceTerminalPorts, options: DeviceTerminalExecutorOptions = {}) {
  const bindings = new Set<Binding>();
  const program = options.program ?? ((alias: string, tmuxSession: string | null) => resolveSshProgram(alias, { tmuxSession }));
  const outputBufferBytes = options.outputBufferBytes ?? DEVICE_TERMINAL_OUTPUT_BUFFER_BYTES;
  let nextGeneration = 0;
  let closed = false;

  function findWindow(sender: object) {
    for (const binding of bindings) if (binding.window.document === sender) return binding;
    return undefined;
  }

  function findInstance(sender: object, instance: unknown) {
    const binding = findWindow(sender);
    return binding?.run?.id === instance ? binding : undefined;
  }

  function stop(binding: Binding) {
    const run = binding.run;
    binding.run = undefined;
    binding.buffer.clear();
    run?.owner.destroy();
  }

  function retire(binding: Binding) {
    if (!bindings.has(binding)) return;
    bindings.delete(binding);
    binding.detach();
    stop(binding);
  }

  function checkHard(binding: Binding) {
    if (closed || !bindings.has(binding)) stale();
    current(binding.opener);
    current(binding.lease);
    if (checkTarget(binding.device, binding.deviceId) !== binding.alias) stale();
    binding.checkConfig();
    if (!bindings.has(binding)) stale();
  }

  function targetInvalid(binding: Binding) {
    try {
      return checkTarget(binding.device, binding.deviceId) !== binding.alias;
    } catch {
      return true;
    }
  }

  function notifyAliasChanged(binding: Binding, instance: string) {
    if (binding.detached) return;
    try {
      binding.window.deliver({
        generation: binding.generation, instance, exit: { code: null, signal: 'alias-changed' },
      });
    } catch {
    }
  }

  function check(binding: Binding) {
    const run = binding.run;
    try {
      checkHard(binding);
      if (binding.detached) stale();
      current(binding.window);
    } catch (error) {
      if (run && targetInvalid(binding)) notifyAliasChanged(binding, run.id);
      retire(binding);
      throw error;
    }
  }

  function detach(binding: Binding) {
    if (binding.detached || !bindings.has(binding)) return;
    binding.detached = true;
  }

  async function open(sender: object, raw: unknown) {
    if (closed) stale();
    const opener = ports.captureOpener(sender);
    if (opener.document !== sender || !opener.owner || !Number.isSafeInteger(opener.ownerGeneration)) stale();
    current(opener);
    const lease = ports.captureLease(opener);
    const checkSource = () => {
      if (closed) stale();
      current(opener);
      current(lease);
    };
    checkSource();
    let device: Target | undefined;
    const self = ports.selfDeviceId();
    if (!self) stale();
    const target = await resolveTerminalTarget(raw, self, async id => {
      device = await ports.captureDevice(id);
      return checkTarget(device, id);
    }, checkSource);
    checkSource();
    if (!device) stale();
    const checkConfig = await ports.ssh.capturePreferenceTarget(target.alias);
    const checkOpen = () => {
      checkSource();
      if (checkTarget(device!, target.deviceId) !== target.alias) stale();
      checkConfig();
    };
    checkOpen();
    const window = await ports.handoff(opener, target.deviceId);
    checkOpen();
    current(window);
    if (!window.document || window.document === sender || window.owner !== opener.owner ||
        window.ownerGeneration !== opener.ownerGeneration || window.deviceId !== target.deviceId ||
        !Number.isSafeInteger(window.generation)) stale();

    const previous = findWindow(window.document);
    if (previous && previous.opener.document === sender && previous.opener.signal === opener.signal &&
        previous.window.signal === window.signal && previous.window.generation === window.generation &&
        previous.deviceId === target.deviceId && previous.alias === target.alias &&
        previous.lease.signal === lease.signal && previous.device.signal === device.signal) {
      check(previous);
      return previous.generation;
    }
    if (previous) retire(previous);
    const signals = new Set([opener.signal, lease.signal, device.signal]);
    const abort = () => retire(binding);
    const binding: Binding = {
      opener, window, lease, device, checkConfig, deviceId: target.deviceId, alias: target.alias,
      windowGeneration: window.generation, generation: ++nextGeneration, startSequence: 0,
      buffer: new DeviceTerminalOutputBuffer(outputBufferBytes),
      detached: false,
      onWindowAbort() {},
      detach() {
        for (const signal of signals) signal.removeEventListener('abort', abort);
        binding.window.signal.removeEventListener('abort', binding.onWindowAbort);
      },
    };
    binding.onWindowAbort = () => detach(binding);
    bindings.add(binding);
    for (const signal of signals) signal.addEventListener('abort', abort, { once: true });
    window.signal.addEventListener('abort', binding.onWindowAbort, { once: true });
    check(binding);
    return binding.generation;
  }

  function launch(binding: Binding, resolved: NonNullable<SshProgram>, cols: number, rows: number) {
    const id = randomUUID();
    const owner = new TerminalOwner();
    const assertRun = () => {
      check(binding);
      if (binding.run?.id !== id || owner.isDestroyed()) stale();
    };
    const deliver = (payload: { chunk: string } | { exit: ExitInfo }) => {
      try {
        if (binding.detached) checkHard(binding);
        else assertRun();
      } catch {
        retire(binding);
        return;
      }
      if ('chunk' in payload) binding.buffer.append(payload.chunk);
      if (binding.detached) return;
      try { binding.window.deliver({ generation: binding.generation, instance: id, ...payload }); }
      catch {
        if (targetInvalid(binding)) notifyAliasChanged(binding, id);
        retire(binding);
      }
    };
    const manager = new PtyManager<TerminalOwner>({
      spawn(command, args, options) {
        assertRun();
        const pty = (ports.spawn ?? defaultPtySpawn)(command, args, options);
        const nativeWrite = pty.write.bind(pty);
        pty.write = data => { assertRun(); nativeWrite(data); };
        return pty;
      },
      sink: {
        emitData: (_owner, data) => deliver({ chunk: data.chunk }),
        emitExit: (_owner, data) => {
          try { deliver({ exit: data.exit }); }
          finally {
            if (binding.run?.id === id) {
              if (binding.detached) retire(binding);
              else stop(binding);
            }
          }
        },
      },
    });
    binding.run = { id, owner, manager, cols, rows };
    try {
      manager.create({ owner, id, cwd: homedir(), program: resolved, cols, rows });
      assertRun();
      return id;
    } catch (error) {
      if (binding.run?.id === id) stop(binding);
      manager.dispose(id);
      throw error;
    }
  }

  async function start(sender: object, generation: unknown, cols: unknown, rows: unknown, tmuxRetain?: boolean) {
    const binding = findWindow(sender);
    if (!binding || binding.generation !== generation) stale();
    check(binding);
    const sequence = ++binding.startSequence;
    const assertStart = () => {
      check(binding);
      if (binding.startSequence !== sequence) stale();
    };
    let instance: string | undefined;
    await startDeviceTerminal(cols, rows, assertStart, async () => {
      const device = await ports.captureDevice(binding.deviceId);
      assertStart();
      try {
        const alias = checkTarget(device, binding.deviceId);
        if (alias !== binding.alias || device.signal !== binding.device.signal) stale();
        return alias;
      } catch (error) {
        retire(binding);
        throw error;
      }
    }, alias => program(alias, tmuxRetain === true ? tmuxSessionName(binding.deviceId, binding.opener.owner) : null), () => stop(binding), (resolved, width, height) => {
      instance = launch(binding, resolved, width, height);
    });
    assertStart();
    if (!instance || binding.run?.id !== instance) stale();
    return instance;
  }

  function receive(sender: object, instance: unknown) {
    const binding = findInstance(sender, instance);
    if (!binding?.run || binding.detached) return;
    return { binding, run: binding.run, ptyId: binding.run.id, generation: binding.generation };
  }

  function reattach(previousDocument: object, nextWindow: WindowBinding, generation: unknown, cols: unknown, rows: unknown) {
    let binding: Binding | undefined;
    for (const candidate of bindings) {
      if (candidate.window.document === previousDocument) { binding = candidate; break; }
    }
    if (!binding || binding.generation !== generation || !binding.detached) stale();
    try {
      checkHard(binding);
      if (!nextWindow.document || nextWindow.document === previousDocument ||
          nextWindow.owner !== binding.opener.owner || nextWindow.ownerGeneration !== binding.opener.ownerGeneration ||
          nextWindow.deviceId !== binding.deviceId || nextWindow.generation !== binding.windowGeneration ||
          nextWindow.signal.aborted) stale();
      current(nextWindow);
    } catch (error) {
      retire(binding);
      throw error;
    }
    if (!isTerminalDimension(cols) || !isTerminalDimension(rows)) throwIpcError('INVALID_PARAMS', 'Invalid terminal size');
    const run = binding.run;
    if (!run || run.owner.isDestroyed()) { retire(binding); stale(); }
    binding.window.signal.removeEventListener('abort', binding.onWindowAbort);
    binding.window = nextWindow;
    binding.detached = false;
    nextWindow.signal.addEventListener('abort', binding.onWindowAbort, { once: true });
    if (run.cols !== cols || run.rows !== rows) {
      try { run.manager.resize(run.id, cols, rows); }
      catch (error) { retire(binding); throw error; }
      run.cols = cols;
      run.rows = rows;
    }
    const replay = binding.buffer.snapshot();
    if (replay) {
      try { nextWindow.deliver({ generation: binding.generation, instance: run.id, chunk: replay }); }
      catch (error) { retire(binding); throw error; }
    }
    return run.id;
  }

  return {
    open, start, reattach,
    write(sender: object, generation: unknown, instance: unknown, data: unknown) {
      const target = receive(sender, instance);
      if (target) writeDeviceTerminal(target, generation, data, (id, input) => {
        try { check(target.binding); } catch { return; }
        if (target.binding.run === target.run) target.run.manager.write(id, input);
      });
    },
    resize(sender: object, generation: unknown, instance: unknown, cols: unknown, rows: unknown) {
      const target = receive(sender, instance);
      if (target) resizeDeviceTerminal(target, generation, cols, rows, (id, width, height) => {
        try { check(target.binding); } catch { return; }
        if (target.binding.run === target.run) target.run.manager.resize(id, width, height);
      });
    },
    dispose() {
      closed = true;
      for (const binding of [...bindings]) retire(binding);
    },
  };
}
