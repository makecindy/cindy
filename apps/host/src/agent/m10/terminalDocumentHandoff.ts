import type { TerminalDocument, TerminalOutput, createM10TerminalHandoff } from '../../../../desktop/src/main/host-window-adapters/m10TerminalHandoff.js';
import type { SshDeviceHostView } from '../../../../desktop/src/shared/sshAccess.js';
import type { PtySpawnFn } from '../../../../desktop/src/main/terminal/ptyFactory.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostSshPool } from '../../ssh/pool.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';

type Lifetime = Pick<TerminalDocument, 'assertCurrent' | 'signal'>;
type Registration = Pick<SshDeviceHostView, 'deviceId' | 'hostId' | 'alias' | 'state'> & Lifetime;
type WindowBinding = TerminalDocument & { deviceId: string; generation: number; deliver(event: TerminalOutput): void };
type Pool = Pick<ReturnType<typeof createHostSshPool>, 'capturePreferenceTarget' | 'assertReplyIdentity'>;

interface TerminalExecutorPorts {
  selfDeviceId(): string | null;
  captureOpener(sender: object): TerminalDocument;
  captureLease(opener: TerminalDocument): Lifetime;
  captureDevice(deviceId: string): Promise<Registration>;
  handoff(opener: TerminalDocument, deviceId: string): Promise<WindowBinding>;
  ssh: Pool;
  spawn: PtySpawnFn;
}

interface TerminalExecutor {
  open(sender: object, raw: unknown): Promise<number>;
  start(sender: object, generation: number, cols: unknown, rows: unknown): Promise<string>;
  write(sender: object, generation: number, instance: string, data: unknown): void;
  resize(sender: object, generation: number, instance: string, cols: unknown, rows: unknown): void;
  dispose(): void;
}

export interface TerminalSource extends TerminalDocument {
  profile: string;
  holdGeneration: number;
  lease: DomainAdmissionLease & { signal: AbortSignal };
  self: string;
  ssh: Pool;
}

export interface TerminalHandoffPorts {
  current(opener: object): TerminalSource | null;
  registration(id: string): Registration | null;
  refresh(id: string, signal: AbortSignal): Promise<void>;
  windows: Pick<ReturnType<typeof createM10TerminalHandoff>, 'handoff'>;
  executor(ports: TerminalExecutorPorts): TerminalExecutor;
  spawn: PtySpawnFn;
}

function stale(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Device terminal expired');
}

export function createTerminalDocumentHandoff(ports: TerminalHandoffPorts) {
  const lifetime = new AbortController();
  const sessions = new Map<object, {
    generation: number;
    start(cols: unknown, rows: unknown): Promise<string>;
    input(instance: string): { executor: TerminalExecutor; epoch: number } | undefined;
    retire(): void;
  }>();

  async function open(sender: object, raw: unknown) {
    const source = ports.current(sender);
    if (!source || source.document !== sender || !source.owner || !source.self) stale();
    const { owner, ownerGeneration, profile, lease, self, ssh, holdGeneration, signal: original } = source;
    const checkLease = captureDomainAdmission(profile, lease);
    const closed = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, original, lease.signal, closed.signal]);
    let device: Registration | undefined;
    let window: WindowBinding | undefined;
    let epoch: number | undefined;
    let starting = false;
    let instance: string | undefined;
    let committed = false;

    function checkDelivery() {
      signal.throwIfAborted();
      const next = ports.current(sender);
      if (!next || next.document !== sender || next.owner !== owner || next.ownerGeneration !== ownerGeneration ||
          next.profile !== profile || next.lease !== lease || next.self !== self || next.signal !== original || next.ssh !== ssh) stale();
      next.assertCurrent();
      checkLease();
      ssh.assertReplyIdentity();
      return next;
    }
    const admission = () => {
      if (checkDelivery().holdGeneration !== holdGeneration) stale();
    };
    const opener = { owner, ownerGeneration, document: sender, signal, assertCurrent: () => { if (committed) checkDelivery(); else admission(); } };
    function checkRegistration() {
      if (!device) stale();
      device.signal.throwIfAborted();
      const live = ports.registration(device.deviceId);
      if (!live || live.signal !== device.signal || live.deviceId !== device.deviceId || live.alias !== device.alias ||
          live.hostId !== device.hostId || live.state !== 'ready') stale();
      live.assertCurrent();
    }
    function checkWindow() {
      if (!window) stale();
      window.signal.throwIfAborted();
      window.assertCurrent();
      checkRegistration();
    }
    function retire() {
      if (closed.signal.aborted) return;
      if (window && sessions.get(window.document)?.retire === retire) sessions.delete(window.document);
      closed.abort();
      executor.dispose();
    }
    admission();
    const executor = ports.executor({
      selfDeviceId: () => self,
      captureOpener: () => opener,
      captureLease: () => ({ signal, assertCurrent: () => { if (committed) checkDelivery(); else admission(); } }),
      async captureDevice(id) {
        admission();
        if (!device) {
          const current = ports.registration(id);
          if (!current || current.deviceId !== id) stale();
          device = { deviceId: id, alias: current.alias, hostId: current.hostId, state: current.state,
            signal: current.signal, assertCurrent: checkRegistration };
          device.signal.addEventListener('abort', retire, { once: true, signal });
        }
        checkRegistration();
        await ports.refresh(id, AbortSignal.any([signal, device.signal]));
        admission();
        checkRegistration();
        return device;
      },
      async handoff(_origin, id) {
        admission();
        checkRegistration();
        const target = await ports.windows.handoff(opener, id, AbortSignal.any([signal, device!.signal]));
        window = target;
        checkWindow();
        target.signal.addEventListener('abort', retire, { once: true, signal });
        return {
          ...target,
          deliver(event) {
            checkDelivery();
            checkWindow();
            if (epoch !== event.generation) stale();
            target.deliver({ ...event, generation: target.generation });
          },
        };
      },
      ssh,
      spawn(command, args, options) {
        checkWindow();
        admission();
        const pty = ports.spawn(command, args, options);
        committed = true;
        const write = pty.write.bind(pty);
        pty.write = data => { admission(); write(data); };
        return pty;
      },
    });
    signal.addEventListener('abort', retire, { once: true });
    try {
      epoch = await executor.open(sender, raw);
      admission();
      checkWindow();
      if (!window) stale();
      const { document, generation } = window;
      sessions.get(document)?.retire();
      sessions.set(document, {
        generation, retire,
        async start(cols, rows) {
          if (starting) stale();
          admission();
          checkWindow();
          starting = true;
          committed = false;
          try {
            instance = await executor.start(document, epoch!, cols, rows);
            checkDelivery();
            checkWindow();
            return instance;
          } catch (error) {
            retire();
            throw error;
          } finally { starting = false; }
        },
        input(id) {
          if (!instance || id !== instance || starting) return;
          try { admission(); checkWindow(); } catch { retire(); return; }
          return { executor, epoch: epoch! };
        },
      });
      return generation;
    } catch (error) {
      retire();
      throw error;
    }
  }

  function receive(document: object, generation: number) {
    const session = sessions.get(document);
    return session?.generation === generation ? session : undefined;
  }

  return {
    open,
    async start(document: object, generation: number, cols: unknown, rows: unknown) {
      const target = receive(document, generation);
      if (!target) stale();
      return target.start(cols, rows);
    },
    write(document: object, generation: number, instance: string, data: unknown) {
      const target = receive(document, generation)?.input(instance);
      target?.executor.write(document, target.epoch, instance, data);
    },
    resize(document: object, generation: number, instance: string, cols: unknown, rows: unknown) {
      const target = receive(document, generation)?.input(instance);
      target?.executor.resize(document, target.epoch, instance, cols, rows);
    },
    dispose() { lifetime.abort(); },
  };
}
