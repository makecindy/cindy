import type { AnalyticsSettingsPayload } from '../../shared/analyticsSettings.js';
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

export function createAnalyticsTransfer(ports: Ports) {
  let busy = false;
  let accepting = false;
  let current: AbortController | undefined;
  let run: (() => Promise<void>) | undefined;
  let reporting: Promise<void> | undefined;
  function retire() {
    run = undefined;
    current?.abort();
    current = undefined;
  }
  function tick() {
    if (!run || busy || reporting) return;
    const work = run;
    reporting = work().catch(() => {
      if (work === run) retire();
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
        stream.owner.ownerGeneration !== stamp.ownerGeneration || stream.signal.aborted || document.aborted || busy || accepting) deny();
    const account = ports.account();
    const eligible = !!account && ports.eligible();
    if (account && account !== stamp.dataOwnerId) deny();
    busy = true;
    retire();
    const generation = current = new AbortController();
    const lifetime = AbortSignal.any([generation.signal, document, stream.signal]);
    const check = () => {
      const active = source.scope();
      if (generation !== current || lifetime.aborted || stream !== source.connection() || !active ||
          active.dataOwnerId !== stamp.dataOwnerId || active.ownerGeneration !== stamp.ownerGeneration ||
          account !== ports.account() || eligible !== (!!account && ports.eligible())) deny();
    };
    let ticket = '';
    const request = async (step: string) => {
      check();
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
      const settings = ports.read();
      if (result.enabled !== enabled || settings.analyticsEnabled !== enabled || result.customized !== !reset ||
          settings.analyticsEnabledCustomized !== !reset || result.consent !== settings.privacyConsentAccepted) deny();
      check();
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
        lifetime.addEventListener('abort', () => { if (generation === current) retire(); }, { once: true });
      }
      return settings;
    } catch (error) {
      if (current === generation) retire();
      throw error;
    } finally { busy = false; }
  }
  async function accept(validate: Check) {
    const consent = ports.consent ?? deny();
    if (busy || accepting) deny();
    accepting = true;
    const epoch = consent.epoch();
    const check = () => {
      validate();
      if (epoch !== consent.epoch()) deny();
    };
    try {
      await consent.write(check);
      check();
      consent.terms();
      ports.publish();
      return ports.read();
    } finally { accepting = false; }
  }
  return { write, accept, retire, tick, busy: () => busy, async close() {
    retire();
    await Promise.all([ports.drain(), reporting]);
  } };
}
