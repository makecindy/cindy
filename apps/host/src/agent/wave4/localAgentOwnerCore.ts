import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { HostWindowEndorsement } from '../../host-confirmations.js';
import type { HostIpcBinding } from '../../ipc-bindings/index.js';

export const LOCAL_AGENT_CHANNELS = [
  'local-agent:connections',
  'local-agent:developer-connection',
  'local-agent:revoke',
  'local-agent:set-create-visible-sessions',
  'local-agent:confirmation:answer',
  'local-agent:confirmation:answer:v2',
] as const;
export type LocalAgentChannel = typeof LOCAL_AGENT_CHANNELS[number];

export interface InstalledLocalAgent {
  readonly bindings: Record<LocalAgentChannel, HostIpcBinding>;
  registered(registration: DocumentRegistration, proof: HostWindowEndorsement): void;
  close(): Promise<void>;
}

export class LocalAgentCloseFailure extends Error {
  constructor(cause: unknown) {
    super('LOCAL_AGENT_CLOSE_FAILED', { cause });
  }
}

export async function closeLocalAgent(agent: Pick<InstalledLocalAgent, 'close'>): Promise<void> {
  try { await agent.close(); }
  catch (error) { throw error instanceof LocalAgentCloseFailure ? error : new LocalAgentCloseFailure(error); }
}

export interface LocalAgentOwnerPorts {
  generation(): readonly unknown[] | null;
  install(signal: AbortSignal): Promise<InstalledLocalAgent>;
  subscribe(listener: () => void): () => void;
  fence?(listener: () => void): () => void;
  resume?(listener: () => void): () => void;
  warn(code: string): void;
  delay?(attempt: number): number;
}

type Listener = (registration: DocumentRegistration, proof: HostWindowEndorsement) => void;
const endorsed = new Map<DocumentRegistration, HostWindowEndorsement>();
const listeners = new Set<Listener>();

export function recordLocalAgentWindow(registration: DocumentRegistration, proof: HostWindowEndorsement) {
  if (registration.signal.aborted || endorsed.has(registration)) return;
  endorsed.set(registration, proof);
  registration.signal.addEventListener('abort', () => endorsed.delete(registration), { once: true });
  for (const listener of [...listeners]) {
    try { listener(registration, proof); } catch { }
  }
}

const same = (a: readonly unknown[] | null, b: readonly unknown[] | null) =>
  !!a && !!b && a.length === b.length && a.every((value, index) => value === b[index]);

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Local application service unavailable');
}

const backoff = (attempt: number) => Math.min(500 * 2 ** Math.max(0, attempt - 1), 30_000);

export function createLocalAgentOwner(ports: LocalAgentOwnerPorts) {
  type Run = { key: readonly unknown[]; abort: AbortController; installing: Promise<InstalledLocalAgent | null> };
  let run: Run | undefined;
  let teardown: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let polling = false;
  let fenced = false;
  let closed = false;
  let unclosed: LocalAgentCloseFailure | undefined;
  const delay = ports.delay ?? backoff;

  function retry(poll = false) {
    if (timer || closed) return;
    attempt += 1;
    polling = poll;
    timer = setTimeout(() => { timer = undefined; sync(); }, delay(attempt));
    timer.unref?.();
  }

  function stop(target: Run) {
    if (run === target) run = undefined;
    target.abort.abort();
    const closing = target.installing.then(agent => agent && closeLocalAgent(agent), () => {});
    teardown = Promise.all([teardown, closing]).then(() => {}, error => {
      unclosed ??= error;
      ports.warn('LOCAL_AGENT_DRAIN_FAILED');
    });
  }

  function start(key: readonly unknown[]) {
    const abort = new AbortController();
    const target: Run = { key, abort, installing: Promise.resolve(null) };
    run = target;
    target.installing = teardown.then(async () => {
      if (run !== target || abort.signal.aborted || !same(ports.generation(), key)) return null;
      const agent = await ports.install(abort.signal);
      if (run !== target || abort.signal.aborted || !same(ports.generation(), key)) {
        await closeLocalAgent(agent);
        return null;
      }
      for (const [registration, proof] of endorsed) {
        if (!registration.signal.aborted) agent.registered(registration, proof);
      }
      attempt = 0;
      return agent;
    }).catch(error => {
      if (error instanceof LocalAgentCloseFailure) unclosed ??= error;
      if (run === target) {
        run = undefined;
        ports.warn('LOCAL_AGENT_START_FAILED');
        retry();
      }
      return null;
    });
  }

  let unsubscribe: (() => void) | undefined;
  function sync() {
    if (closed) return;
    unsubscribe ??= subscribeAll();
    const key = fenced ? null : ports.generation();
    if (run && !same(run.key, key)) stop(run);
    if (key && !run && timer && polling) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (key && !run && !timer) start(key);
    else if (!key && !run && endorsed.size > 0) retry(true);
  }

  function subscribeAll() {
    const offs = [ports.subscribe(sync),
      ports.fence?.(() => { fenced = true; sync(); }) ?? (() => {}),
      ports.resume?.(() => { fenced = false; sync(); }) ?? (() => {})];
    return () => { for (const off of offs) off(); };
  }

  function onWindow(registration: DocumentRegistration, proof: HostWindowEndorsement) {
    void run?.installing.then(agent => {
      if (agent && !registration.signal.aborted) agent.registered(registration, proof);
    });
    sync();
  }
  listeners.add(onWindow);

  async function current() {
    sync();
    const target = run ?? unavailable();
    const agent = await target.installing;
    if (!agent || run !== target || target.abort.signal.aborted) unavailable();
    return agent;
  }

  const bindings = Object.fromEntries(LOCAL_AGENT_CHANNELS.map(channel => [channel,
    (async (args, ctx) => (await current()).bindings[channel](args, ctx)) satisfies HostIpcBinding,
  ])) as Record<LocalAgentChannel, HostIpcBinding>;

  function close() {
    closed = true;
    clearTimeout(timer);
    timer = undefined;
    listeners.delete(onWindow);
    unsubscribe?.();
    if (run) stop(run);
    return teardown;
  }

  return {
    bindings,
    sync,
    running: () => !!run,
    drained: () => teardown,
    close,
    async closeForExit() {
      await close();
      if (unclosed) throw unclosed;
    },
  };
}
