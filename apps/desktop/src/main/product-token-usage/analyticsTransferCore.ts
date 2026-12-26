import type { AnalyticsSettingsPayload } from '../../shared/analyticsSettings.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import type { ModelPageConnection } from '../../shared/officialModelPaging.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type Check = () => void;
export type AnalyticsTransport = (body: object) => Promise<unknown>;
type Receipt = { step: string; ticket: string; enabled: boolean; consent: boolean; customized: boolean; batch: boolean };
type Source = {
  scope(): { dataOwnerId: string | null; ownerGeneration: number } | null;
  connection(): ModelPageConnection | undefined;
};
type Ports = {
  drain(): Promise<void>;
  resume(check: Check): void;
  account(): string | null;
  eligible(): boolean;
  read(): AnalyticsSettingsPayload;
  publish(enabled?: boolean): void;
  consent?: { epoch(): number; write(check: Check): Promise<void>; terms(): void };
  dispatch(call: () => Promise<void>, check: Check): Promise<void>;
};
const deny = (): never => throwIpcError('PRECONDITION_FAILED', 'Statistics transfer expired');
const RECONCILE_DELAYS_MS = [50, 150, 350, 750, 1_500, 3_000, 6_000] as const;
const sameSettings = (a: AnalyticsSettingsPayload, b: AnalyticsSettingsPayload): boolean =>
  a.analyticsEnabled === b.analyticsEnabled &&
  a.analyticsEnabledCustomized === b.analyticsEnabledCustomized &&
  a.privacyConsentAccepted === b.privacyConsentAccepted &&
  a.allowed === b.allowed;

export function createAnalyticsTransfer(ports: Ports) {
  let busy = false;
  let accepting = false;
  let closed = false;
  let current: AbortController | undefined;
  let run: (() => Promise<void>) | undefined;
  let reporting: Promise<void> | undefined;
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingReconcile: {
    run: () => 'published' | 'unchanged' | 'stop';
    attempt: number;
    baseline?: AnalyticsSettingsPayload;
  } | undefined;
  function pauseReconcileTimer() {
    if (reconcileTimer !== undefined) {
      clearTimeout(reconcileTimer);
      reconcileTimer = undefined;
    }
  }
  function clearReconcile() {
    pauseReconcileTimer();
    pendingReconcile = undefined;
  }
  function scheduleReconcile() {
    const task = pendingReconcile;
    if (!task || closed || busy || accepting || reconcileTimer !== undefined) return;
    if (task.attempt >= RECONCILE_DELAYS_MS.length) return;
    const delayMs = RECONCILE_DELAYS_MS[task.attempt];
    reconcileTimer = setTimeout(() => {
      reconcileTimer = undefined;
      if (pendingReconcile !== task || closed || busy || accepting) return;
      task.attempt += 1;
      if (task.run() === 'unchanged') scheduleReconcile();
      else if (pendingReconcile === task) pendingReconcile = undefined;
    }, delayMs);
    reconcileTimer.unref?.();
  }
  function retireCurrent() {
    run = undefined;
    current?.abort();
    current = undefined;
  }
  function retire() {
    clearReconcile();
    retireCurrent();
  }
  function tick() {
    if (pendingReconcile && !busy && !accepting && !closed) {
      const task = pendingReconcile;
      if (task.run() !== 'unchanged' && pendingReconcile === task) clearReconcile();
    }
    if (!run || busy || reporting) return;
    const work = run;
    reporting = work().catch(() => {
      if (work === run) retireCurrent();
    }).finally(() => { reporting = undefined; });
    return reporting;
  }
  async function write(source: Source, document: AbortSignal, channel: string, args: readonly unknown[], invoke: AnalyticsTransport) {
    const reset = channel === 'analytics:settings-reset-enabled';
    if (reset ? args.length : channel !== 'analytics:settings-set-enabled' || args.length !== 1 || typeof args[0] !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'Invalid statistics change');
    const enabled = reset || args[0] === true;
    const stream = source.connection() ?? deny();
    const stamp = source.scope() ?? deny();
    if (!stamp.dataOwnerId || stream.owner.dataOwnerId !== stamp.dataOwnerId ||
        stream.owner.ownerGeneration !== stamp.ownerGeneration || stream.signal.aborted || document.aborted || busy || accepting || closed) deny();
    const account = ports.account();
    const eligible = !!account && ports.eligible();
    if (account && account !== stamp.dataOwnerId) deny();
    busy = true;
    pauseReconcileTimer();
    retireCurrent();
    const generation = current = new AbortController();
    const lifetime = AbortSignal.any([generation.signal, document, stream.signal]);
    const check = () => {
      const active = source.scope();
      if (generation !== current || lifetime.aborted || stream !== source.connection() || !active ||
          active.dataOwnerId !== stamp.dataOwnerId || active.ownerGeneration !== stamp.ownerGeneration ||
          account !== ports.account() || eligible !== (!!account && ports.eligible())) deny();
    };
    const readSafe = (): AnalyticsSettingsPayload | undefined => {
      try {
        return ports.read();
      } catch {
        return undefined;
      }
    };
    let ticket = '';
    let before: AnalyticsSettingsPayload | undefined;
    let finishing = false;
    let finished = false;
    let published = false;
    const request = async (step: string) => {
      check();
      if (step === 'finish') {
        before = pendingReconcile ? pendingReconcile.baseline : readSafe();
        finishing = true;
      }
      const value = await invoke({ step, ticket, enabled, reporting: eligible }) as Receipt;
      check();
      if (!value || value.step !== step || typeof value.ticket !== 'string' || !value.ticket || value.ticket === ticket ||
          typeof value.batch !== 'boolean' || step !== 'batch' && value.batch) deny();
      ticket = value.ticket;
      return value;
    };
    try {
      await Promise.all([ports.drain(), reporting]);
      await request('drain');
      await request('apply');
      const result = await request('finish');
      finished = true;
      const settings = ports.read();
      if (result.enabled !== enabled || settings.analyticsEnabled !== enabled || result.customized !== !reset ||
          settings.analyticsEnabledCustomized !== !reset || result.consent !== settings.privacyConsentAccepted) deny();
      check();
      published = true;
      clearReconcile();
      ports.publish(reset ? undefined : enabled);
      check();
      if (eligible && settings.allowed && enabled && result.consent) {
        const authorize = () => { check(); if (!ports.read().allowed) deny(); };
        ports.resume(authorize);
        run = async () => {
          for (;;) {
            authorize();
            const { batch } = await request('batch');
            if (!batch) return;
            authorize();
            await ports.dispatch(async () => { authorize(); await request('ack'); }, authorize);
          }
        };
        lifetime.addEventListener('abort', () => { if (generation === current) retireCurrent(); }, { once: true });
      }
      return settings;
    } catch (error) {
      const abortedBeforeRetire = lifetime.aborted;
      if (current === generation) retireCurrent();
      if (finishing && !published && !closed && !(isIpcError(error) && error.code === 'OWNER_CHANGED')) {
        const tryReconcile = (): 'published' | 'unchanged' | 'stop' => {
          const active = source.scope();
          const sameOwner = !!active && active.dataOwnerId === stamp.dataOwnerId && account === ports.account();
          if (closed || !sameOwner) return 'stop';
          const after = readSafe();
          if (!after) return 'unchanged';
          const matchesTarget = after.analyticsEnabled === enabled && after.analyticsEnabledCustomized === !reset;
          if (before ? !sameSettings(before, after) : matchesTarget) {
            try {
              ports.publish();
            } catch {
              return 'unchanged';
            }
            clearReconcile();
            return 'published';
          }
          return 'unchanged';
        };
        const outcome = tryReconcile();
        const uncertain = finished || abortedBeforeRetire || (isIpcError(error) && error.code === 'RESULT_UNKNOWN');
        if (outcome === 'unchanged' && uncertain) {
          pendingReconcile = { run: tryReconcile, attempt: 0, baseline: before };
        }
      }
      throw error;
    } finally {
      busy = false;
      scheduleReconcile();
    }
  }
  async function accept(validate: Check) {
    const consent = ports.consent ?? deny();
    if (busy || accepting || closed) deny();
    accepting = true;
    pauseReconcileTimer();
    const epoch = consent.epoch();
    const check = () => {
      validate();
      if (epoch !== consent.epoch()) deny();
    };
    try {
      await consent.write(check);
      check();
      consent.terms();
      clearReconcile();
      ports.publish();
      return ports.read();
    } finally {
      accepting = false;
      scheduleReconcile();
    }
  }
  return { write, accept, retire, tick, busy: () => busy, async close() {
    closed = true;
    clearReconcile();
    retire();
    await Promise.all([ports.drain(), reporting]);
  } };
}
