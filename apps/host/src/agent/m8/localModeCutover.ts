import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import {
  verifyLocalTarget, type LocalAction, type LocalSource, type LocalWindow,
} from '../../../../desktop/src/main/host-window-adapters/m8LocalModeRequest.js';
import { captureDomainAdmission } from '../../assembly/domain-admission.ts';
import { createHostLocalMode, LOCAL_PROFILE_DATA_OWNER_ID, readHostStartupMode } from '../../auth/local-mode.ts';
import type { projectHostAuthState } from '../../auth-state.ts';

type Ports = Parameters<typeof createHostLocalMode<ReturnType<typeof projectHostAuthState>>>[0] & {
  instanceId: string;
  holdGeneration(): number;
  assertWritable(): void;
};

function denied(): never {
  throw createIpcError('PERMISSION_DENIED', 'Invalid local mode ticket');
}

function changed(): never {
  throw createIpcError('PRECONDITION_FAILED', 'Local mode authority changed');
}

export function createLocalModeCutover(ports: Ports) {
  const core = createHostLocalMode(ports);
  const instance = ports.instanceId;
  type Ticket = ReturnType<typeof bind>;
  const pending = new Map<string, Ticket>();
  const dispatch = new AsyncLocalStorage<{ ticket?: Ticket }>();

  function bind(window: LocalWindow, action: LocalAction, source: LocalSource) {
    const { id: document, signal } = window;
    const lease = ports.admission();
    const admitted = captureDomainAdmission(ports.profile, lease);
    const original = { ...ports.snapshot() };
    const hold = ports.holdGeneration();
    const expires = performance.now() + 30_000;
    let committed = false;
    let started = false;
    if (source.mode !== original.mode || source.dataOwnerId !== original.owner ||
        source.ownerGeneration !== original.generation || !Number.isSafeInteger(original.generation + 1) ||
        (original.mode === 'local') !== (action === 'exit-local')) changed();

    function checkWindow() {
      if (ports.instanceId !== instance || window.id !== document || window.signal !== signal || signal.aborted) denied();
      window.assertCurrent();
      admitted();
    }
    function writable() {
      checkWindow();
      ports.assertWritable();
      const now = ports.snapshot();
      if (hold !== ports.holdGeneration() || original.generation !== now.generation ||
          original.mode !== now.mode || original.owner !== now.owner) changed();
    }
    function target() {
      checkWindow();
      const now = ports.snapshot();
      const local = action === 'enter-local';
      if (now.mode !== (local ? 'local' : 'signed-out') || now.owner !== (local ? LOCAL_PROFILE_DATA_OWNER_ID : null) ||
          now.generation !== original.generation + 1 || readHostStartupMode(ports.profile, lease) !== now.mode) changed();
    }
    writable();
    return {
      expires,
      current() { if (committed) target(); else checkWindow(); },
      async run(requested: LocalAction, check: () => void) {
        if (started || requested !== action || performance.now() >= expires) denied();
        started = true;
        writable();
        if (ports.snapshot().dbEpoch !== original.dbEpoch) changed();
        const guard = () => { check(); writable(); };
        const state = await (action === 'enter-local' ? core.enterLocal(guard) : core.exitLocal(guard));
        target();
        verifyLocalTarget(state, action, original.generation);
        committed = true;
        return state;
      },
      async assertCommitted() {
        if (!committed) changed();
        target();
      },
    };
  }

  async function authorize(window: LocalWindow, expectedInstance: string, action: LocalAction, source: LocalSource) {
    if (!instance || expectedInstance !== instance || !window.id || (action !== 'enter-local' && action !== 'exit-local')) denied();
    for (const [id, item] of pending) if (performance.now() >= item.expires) pending.delete(id);
    if (pending.size >= 128) changed();
    const ticket = bind(window, action, source);
    const id = randomUUID();
    pending.set(id, ticket);
    return { id, instance, document: window.id, assertCommitted: ticket.assertCommitted };
  }

  function captureDocument(id: string) {
    const ticket = pending.get(id);
    if (!ticket) denied();
    pending.delete(id);
    return {
      assertCurrent() {
        ticket.current();
        const call = dispatch.getStore();
        if (call) call.ticket = ticket;
      },
    };
  }

  function perform(action: LocalAction, check: () => void) {
    const call: { ticket?: Ticket } = {};
    dispatch.run(call, check);
    if (!call.ticket) denied();
    return call.ticket.run(action, check);
  }

  return {
    authorize, recover: core.recover,
    localMode: {
      captureDocument,
      enterLocal: (check: () => void) => perform('enter-local', check),
      exitLocal: (check: () => void) => perform('exit-local', check),
    },
  };
}
