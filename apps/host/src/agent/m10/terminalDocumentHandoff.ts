import type { TerminalDocument, TerminalOutput } from '../../../../desktop/src/main/host-window-adapters/m10TerminalHandoff.js';
import type { SshDeviceHostView } from '../../../../desktop/src/shared/sshAccess.js';
import type { PtySpawnFn } from '../../../../desktop/src/main/terminal/ptyFactory.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { DEVICE_TERMINAL_RECOVERY_GRACE_MS } from '../../../../desktop/src/shared/deviceTerminal.js';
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
  start(sender: object, generation: number, cols: unknown, rows: unknown, tmuxRetain?: boolean): Promise<string>;
  reattach(previousDocument: object, window: WindowBinding, generation: number, cols: unknown, rows: unknown): string;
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
  windows: {
    handoff(opener: TerminalDocument, deviceId: string, lifetime: AbortSignal): Promise<WindowBinding>;
  };
  executor(ports: TerminalExecutorPorts): TerminalExecutor;
  spawn: PtySpawnFn;
  recoveryGraceMs?: number;
}

function stale(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Device terminal expired');
}

type Session = {
  generation: number;
  start(cols: unknown, rows: unknown, tmuxRetain?: boolean): Promise<string>;
  reattach(document: object, generation: number, cols: unknown, rows: unknown): Promise<string>;
  input(instance: string): { executor: TerminalExecutor; epoch: number } | undefined;
  retire(): void;
};

export function createTerminalDocumentHandoff(ports: TerminalHandoffPorts) {
  const lifetime = new AbortController();
  const graceMs = ports.recoveryGraceMs ?? DEVICE_TERMINAL_RECOVERY_GRACE_MS;
  const sessions = new Map<object, Session>();
  const detachedSessions = new Set<Session>();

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
    let session: Session | undefined;
    let document: object | undefined;
    let detached = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let starting = false;
    let instance: string | undefined;
    let committed = false;
    let executor: TerminalExecutor | undefined;

    function checkHard() {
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
      if (checkHard().holdGeneration !== holdGeneration) stale();
    };
    const opener = { owner, ownerGeneration, document: sender, signal, assertCurrent: () => { if (committed) checkHard(); else admission(); } };
    function checkRegistration() {
      if (!device) stale();
      device.signal.throwIfAborted();
      const live = ports.registration(device.deviceId);
      if (!live || live.signal !== device.signal || live.deviceId !== device.deviceId || live.alias !== device.alias ||
          live.hostId !== device.hostId || live.state !== 'ready') stale();
      live.assertCurrent();
    }
    function checkWindow() {
      if (detached || !window) stale();
      window.signal.throwIfAborted();
      window.assertCurrent();
      checkRegistration();
    }
    function clearGrace() {
      if (!graceTimer) return;
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    function retire() {
      if (closed.signal.aborted) return;
      clearGrace();
      detached = false;
      if (session) {
        if (document && sessions.get(document) === session) sessions.delete(document);
        detachedSessions.delete(session);
        session = undefined;
      } else if (document) {
        sessions.delete(document);
      }
      document = undefined;
      closed.abort();
      executor?.dispose();
    }
    function detachWindow() {
      if (closed.signal.aborted || detached || !session) return;
      detached = true;
      detachedSessions.add(session);
      if (document && sessions.get(document) === session) sessions.delete(document);
      clearGrace();
      const timer = setTimeout(() => {
        if (session && detached) retire();
      }, graceMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') timer.unref();
      graceTimer = timer;
    }
    function bindWindow(target: WindowBinding): WindowBinding {
      return {
        ...target,
        assertCurrent() {
          checkHard();
          checkRegistration();
          target.signal.throwIfAborted();
          target.assertCurrent();
          if (window !== target) stale();
        },
        deliver(event) {
          if ('exit' in event && event.exit.signal === 'alias-changed') {
            signal.throwIfAborted();
            if (detached || window !== target || target.signal.aborted) stale();
            target.assertCurrent();
            if (epoch !== event.generation) stale();
            target.deliver({ ...event, generation: target.generation });
            return;
          }
          checkHard();
          if (detached || window !== target) stale();
          checkWindow();
          if (epoch !== event.generation) stale();
          target.deliver({ ...event, generation: target.generation });
        },
      };
    }
    const onWindowAbort = () => detachWindow();
    executor = ports.executor({
      selfDeviceId: () => self,
      captureOpener: () => opener,
      captureLease: () => ({ signal, assertCurrent: () => { if (committed) checkHard(); else admission(); } }),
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
        if (!target.document || target.document === sender || target.owner !== owner ||
            target.ownerGeneration !== ownerGeneration || target.deviceId !== id ||
            !Number.isSafeInteger(target.generation) || target.signal.aborted) stale();
        window = target;
        checkWindow();
        return bindWindow(target);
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
    const createSession = (generationNumber: number): Session => {
      const entry: Session = {
        generation: generationNumber,
        async start(cols, rows, tmuxRetain) {
          if (starting) stale();
          admission();
          checkWindow();
          starting = true;
          committed = false;
          try {
            instance = await executor!.start(document!, epoch!, cols, rows, tmuxRetain);
            checkHard();
            checkWindow();
            return instance;
          } catch (error) {
            retire();
            throw error;
          } finally { starting = false; }
        },
        async reattach(nextDocument, generation, cols, rows) {
          if (starting || generation !== generationNumber || !detached || !window || !document) stale();
          if (nextDocument === document) stale();
          starting = true;
          try {
            admission();
            const target = await ports.windows.handoff(opener, device!.deviceId, AbortSignal.any([signal, device!.signal]));
            if (!target.document || target.document !== nextDocument || target.document === sender ||
                nextDocument === document || target.owner !== owner || target.ownerGeneration !== ownerGeneration ||
                target.deviceId !== device!.deviceId || target.generation !== generationNumber ||
                target.signal.aborted) stale();
            checkHard();
            checkRegistration();
            const previousDocument = document;
            window = target;
            document = nextDocument;
            detached = false;
            detachedSessions.delete(entry);
            clearGrace();
            sessions.set(nextDocument, entry);
            target.signal.addEventListener('abort', onWindowAbort, { once: true, signal });
            const reattached = executor!.reattach(previousDocument, bindWindow(target), epoch!, cols, rows);
            checkWindow();
            instance = reattached;
            return reattached;
          } catch (error) {
            retire();
            throw error;
          } finally { starting = false; }
        },
        input(id) {
          if (!instance || id !== instance || starting) return;
          try { admission(); checkWindow(); } catch { retire(); return; }
          return { executor: executor!, epoch: epoch! };
        },
        retire,
      };
      return entry;
    };
    signal.addEventListener('abort', retire, { once: true });
    try {
      epoch = await executor.open(sender, raw);
      admission();
      checkWindow();
      if (!window || !window.document) stale();
      document = window.document;
      const entry = createSession(window.generation);
      session = entry;
      window.signal.addEventListener('abort', onWindowAbort, { once: true, signal });
      if (window.signal.aborted) stale();
      sessions.get(document)?.retire();
      sessions.set(document, entry);
      return window.generation;
    } catch (error) {
      retire();
      throw error;
    }
  }

  function receive(document: object, generation: number) {
    const session = sessions.get(document);
    return session?.generation === generation ? session : undefined;
  }

  function findDetached(generation: number) {
    let match: Session | undefined;
    for (const candidate of detachedSessions) {
      if (candidate.generation !== generation) continue;
      if (match) return undefined;
      match = candidate;
    }
    return match;
  }

  return {
    open,
    async start(document: object, generation: number, cols: unknown, rows: unknown, tmuxRetain?: boolean) {
      const attached = receive(document, generation);
      if (attached) return attached.start(cols, rows, tmuxRetain);
      const target = findDetached(generation);
      if (!target) stale();
      return target.reattach(document, generation, cols, rows);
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
