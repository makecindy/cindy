import type { IpcMainInvokeEvent } from 'electron';
import { createIpcError } from '../../shared/ipc-errors.js';
import { captureProviderWindow } from './providerImportWindowCore.js';

type Job = { ownerId?: string; issued: Promise<string>; cancelled: boolean };
const jobs = new WeakMap<AbortSignal, Map<string, Job>>();
const login = 'maker:provider:oauth:login';
const cancel = 'maker:provider:oauth:cancel';
const logout = 'maker:provider:oauth:logout';

function invalid(): never {
  throw createIpcError('INVALID_PARAMS', 'Invalid provider authorization');
}

function options(value: unknown, allowed: string[]) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) invalid();
  return value as Record<string, unknown>;
}

function address(value: unknown) {
  if (typeof value !== 'string' || !URL.canParse(value)) invalid();
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) invalid();
  return url.href;
}

export async function invokeProviderOAuth(event: IpcMainInvokeEvent, document: { id: string; signal: AbortSignal },
  channel: string, args: readonly unknown[], call: (key: string, body: unknown) => Promise<unknown>) {
  const { check, native } = captureProviderWindow(event, document);
  const [id, raw, extra] = args;
  if (typeof id !== 'string' || !id || args.length > (channel === logout ? 3 : 2)) invalid();
  const active = jobs.get(document.signal) ?? new Map<string, Job>();
  jobs.set(document.signal, active);
  if (channel === logout) {
    const opts = options(extra, ['source', 'codexImageGenerationRestartPolicy']);
    if (opts.source !== undefined && opts.source !== 'manual-settings' ||
        opts.codexImageGenerationRestartPolicy !== undefined && opts.codexImageGenerationRestartPolicy !== 'interrupt') invalid();
    const result = await call(channel, { id, ...(raw !== undefined && { owner: raw }),
      ...(opts.codexImageGenerationRestartPolicy && { interrupt: true }) });
    check();
    return result;
  }
  const opts = options(raw, channel === login ? ['ownerId', 'method'] : ['ownerId', 'releaseOwner']);
  const { ownerId } = opts;
  if (ownerId !== undefined && (typeof ownerId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(ownerId))) invalid();
  if (channel === cancel) {
    if ((opts.releaseOwner !== undefined && typeof opts.releaseOwner !== 'boolean') ||
      Boolean(opts.releaseOwner) !== Boolean(ownerId)) invalid();
    const job = active.get(id);
    if (!job || (ownerId && job.ownerId !== ownerId)) return { ok: true };
    job.cancelled = true;
    const ticket = await job.issued;
    check();
    await call(cancel, { ticket });
    check();
    return { ok: true };
  }
  if (channel !== login) invalid();
  if (active.has(id)) return { ok: false, reason: 'login_in_progress' };
  const issued = call(login, { id, ...(ownerId && { ownerId }), ...(opts.method !== undefined && { method: opts.method }) })
    .then(reply => {
      if (!reply || typeof reply !== 'object' || !('ticket' in reply) || typeof reply.ticket !== 'string') invalid();
      return reply.ticket;
    });
  const job: Job = { issued, ownerId, cancelled: false };
  active.set(id, job);
  const cancelled = { ok: false, reason: 'login_cancelled' };
  try {
    const ticket = await issued;
    check();
    if (job.cancelled) return cancelled;
    const observe = async () => {
      const progress = await call(login, { ticket, step: 'observe' }) as Record<string, unknown>;
      check();
      if (job.cancelled || progress.ended) return;
      if (progress.ready) return call(login, { ticket, step: 'commit' });
      if (progress.phase === 'browser-url') {
        const url = address(progress.url);
        if (!native.openAuthorization) invalid();
        await native.openAuthorization(url);
        check();
        if (job.cancelled) return;
      } else if (progress.phase === 'device-code') address(progress.verificationUrl);
      else invalid();
      event.sender.send('maker:provider:oauth:progress', { ...progress, providerId: id, ownerId });
      check();
      if (job.cancelled) return;
      const intent = await call(login, { ticket, step: 'ack' });
      check();
      if (!job.cancelled && intent && typeof intent === 'object' && 'ready' in intent && intent.ready === true)
        await call(login, { ticket, step: 'commit' });
    };
    try {
      const [, result] = await Promise.all([observe(), call(login, { ticket, step: 'run' })]);
      check();
      return result;
    } catch (error) {
      check();
      if (job.cancelled) return cancelled;
      await call(cancel, { ticket }).catch(() => undefined);
      throw error;
    }
  } finally {
    if (active.get(id) === job) active.delete(id);
  }
}
