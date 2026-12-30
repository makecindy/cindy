import { acpHarnessKeyFromProviderId, acpHostProviderIdFromProviderId } from '@cindy/maker-core';
import type { RoutingDescriptor } from '@cindy/model-providers';
import { meResponseSchema } from '@cindy/auth-client';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { directCompanyTokenRoute } from './companyTokenRoute.js';
import { dailyUploadSlot, latestUploadableDay } from './enterpriseDailyUpload.js';
import { CompanyTokenQueue, companyTokenDayTimestamp, projectUsage, type CompanyPolicy } from './companyTokenQueue.js';
import { installCompanyUsageCapture, installExecutionReporting, type CompanyModelTokens } from './companyTokenFacts.js';

export const COMPANY_TOKEN_POLICY_CHECK_INTERVAL_MS = 12 * 60 * 60_000;
export const COMPANY_TOKEN_RETRY_INTERVAL_MS = 5 * 60_000;
export const COMPANY_TOKEN_REQUEST_TIMEOUT_MS = 10_000;

export interface CompanyTokenReportingAuthState {
  mode: string;
  isAuthenticated: boolean;
  canEnterApp: boolean;
  ownerGeneration: number;
  deviceId: string | null | undefined;
  user: {
    id: string;
    orgId?: string | null;
    membershipKind?: string | null;
  } | null;
}

export interface CompanyTokenReportingPorts {
  storageDir: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  getAuthState: () => CompanyTokenReportingAuthState;
  getAccessToken: () => string | null;
  getActiveAuthRealm: () => 'cn' | 'global';
  onAuthStateChange: (listener: () => void) => () => void;
  refreshAuth: (options: { serverRejectedToken: boolean }) => Promise<boolean>;
  getAuthApiBaseUrl: (realm: 'cn' | 'global') => string;
  readPreference: () => boolean | null;
  subscribePreference: (listener: (personalAnalyticsAllowed: boolean, explicitEnabled?: boolean) => void) => () => void;
  getActiveCatalog: () => {
    providers: ReadonlyArray<{
      id: string;
      routing: Partial<Record<'claude-code' | 'codex' | 'pi', RoutingDescriptor | undefined>>;
    }>;
  };
  getPluginHarnessRegistry: () => {
    list(): ReadonlyArray<{ key: string; reportsUsage?: boolean }>;
  };
  readByokInferenceBase: (providerId: string) => string | null | undefined;
  effectiveXdGatewayBaseUrl: () => string;
  canWrite?: () => boolean;
  onSuspend?: (listener: () => void) => () => void;
  onResume?: (listener: () => void) => () => void;
  installCompanyUsageCapture?: typeof installCompanyUsageCapture;
  installExecutionReporting?: typeof installExecutionReporting;
}

interface Identity {
  owner: string;
  rateKey: string;
  orgId: string;
  member: string;
  token: string;
  generation: number;
  base: string;
  device: string;
}

type Policy = CompanyPolicy & {
  participating: boolean;
  models: Set<string>;
  generation: number;
  until: number;
};

class CompanyResponseError extends Error {
  constructor(readonly status: number) {
    super('Company request failed');
  }
}

class CompanyRateLimitError extends Error {
  constructor(readonly retryAt: number) {
    super('Company request deferred');
  }
}

function rateLimitUntil(header: string | null) {
  const now = Date.now();
  const delay = header && /^\d+$/.test(header) ? Number(header) * 1000
    : header ? Date.parse(header) - now : COMPANY_TOKEN_RETRY_INTERVAL_MS;
  return now + (Number.isFinite(delay) ? Math.max(1_000, delay) : COMPANY_TOKEN_RETRY_INTERVAL_MS)
    + 250 + Math.floor(Math.random() * 750);
}

function projectTurn(models: ReadonlySet<string>, day: string, samples: readonly CompanyModelTokens[]) {
  return samples.flatMap(sample => {
    const row = projectUsage(models, day, sample.model, sample);
    return row ? [row] : [];
  });
}

export function createCompanyTokenReportingCore(ports: CompanyTokenReportingPorts) {
  const writable = () => !disposed && (ports.canWrite ? ports.canWrite() : true);
  const identity = (): Identity | null => {
    const state = ports.getAuthState();
    const user = state.user;
    const token = ports.getAccessToken();
    if (
      state.mode !== 'cloud' ||
      !state.isAuthenticated ||
      !state.canEnterApp ||
      !user?.orgId ||
      user.membershipKind !== 'org' ||
      !token ||
      !state.deviceId
    )
      return null;
    const realm = ports.getActiveAuthRealm();
    let base: string;
    try {
      base = ports.getAuthApiBaseUrl(realm);
    } catch {
      return null;
    }
    if (!base) return null;
    return {
      owner: JSON.stringify([realm, user.orgId, user.id]),
      rateKey: JSON.stringify([realm, user.id]),
      orgId: user.orgId,
      member: user.id,
      token,
      generation: state.ownerGeneration,
      base,
      device: state.deviceId,
    };
  };
  const current = (id: Identity) => {
    const active = identity();
    return (
      active?.owner === id.owner &&
      active.generation === id.generation &&
      active.base === id.base &&
      active.device === id.device
    );
  };

  const executorRetryAt = new Map<string, number>();
  const activeRenewals = new Map<string, Promise<void>>();
  const deferredRenewals = new Map<string, number>();

  let requests = new AbortController();
  let uploads = new AbortController();
  let recoveringIdentity: number | undefined;
  let directQuarantined = false;
  const directRetryAt = new Map<string, number>();

  async function sendRequest(signal: AbortSignal, id: Identity, route: string, method = 'GET', body?: object) {
    if (!writable() || !current(id)) throw new Error('Company identity changed');
    const response = await ports.fetch(id.base + route, {
      method,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(COMPANY_TOKEN_REQUEST_TIMEOUT_MS)]),
      headers: {
        Authorization: 'Bearer ' + id.token,
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok && response.status !== 429) throw new CompanyResponseError(response.status);
    return response;
  }

  const request = async (id: Identity, route: string, method?: string, body?: object): Promise<Response> => {
    if (!writable()) throw new Error('Company reporting suspended');
    if (!current(id) || recoveringIdentity !== undefined) throw new CompanyResponseError(401);
    const granting = route.endsWith('/grants');
    const renewing = granting || route.endsWith('/redeem');
    const version = invalidation;
    const checking = route.endsWith('/receipts/check');
    const executor = renewing || checking || route.includes('/receipts/');
    const directBatch = !executor && route.endsWith('/batches');
    if (directBatch) {
      const retryAt = directRetryAt.get(id.rateKey) ?? 0;
      if (retryAt > Date.now()) throw new CompanyRateLimitError(retryAt);
    }
    if (executor) {
      const retryAt = executorRetryAt.get(id.rateKey) ?? 0;
      if (retryAt > Date.now()) {
        if (renewing) deferredRenewals.set(id.rateKey, retryAt + 30_000);
        throw new CompanyRateLimitError(retryAt);
      }
      const renewalDeadline = deferredRenewals.get(id.rateKey) ?? 0;
      if (!renewing && renewalDeadline > Date.now()) throw new CompanyRateLimitError(renewalDeadline);
      const active = activeRenewals.get(id.rateKey);
      if (!renewing && active) {
        await active;
        if (invalidation !== version) throw new Error('Company policy changed');
        return request(id, route, method, body);
      }
      deferredRenewals.delete(id.rateKey);
    }
    const signal = route.endsWith('/participation')
      ? requests.signal
      : AbortSignal.any([requests.signal, uploads.signal]);
    const renewal = renewing ? Promise.withResolvers<void>() : undefined;
    const active = renewal && Promise.all([activeRenewals.get(id.rateKey), renewal.promise]).then(() => {
      if (activeRenewals.get(id.rateKey) === active) activeRenewals.delete(id.rateKey);
    });
    if (active) activeRenewals.set(id.rateKey, active);
    try {
      const response = await sendRequest(signal, id, route, method, body);
      if (response.status === 429) {
        const retryAt = rateLimitUntil(response.headers.get('Retry-After'));
        if (directBatch) directRetryAt.set(id.rateKey, retryAt);
        const until = executor ? Math.max(executorRetryAt.get(id.rateKey) ?? 0, retryAt) : retryAt;
        if (executor) executorRetryAt.set(id.rateKey, until);
        if (renewing) deferredRenewals.set(id.rateKey, until + 30_000);
        throw new CompanyRateLimitError(until);
      }
      return response;
    } catch (error) {
      if (error instanceof CompanyResponseError && writable() && current(id) && invalidation === version) {
        if (error.status === 401) {
          policy = null;
          liveReceipts.clear();
          const recoveryVersion = ++invalidation;
          uploads.abort();
          uploads = new AbortController();
          recoveringIdentity = recoveryVersion;
          void ports.refreshAuth({ serverRejectedToken: true }).catch(() => false).then(refreshed => {
            if (recoveringIdentity !== recoveryVersion) return;
            recoveringIdentity = undefined;
            if (invalidation !== recoveryVersion || !writable() || !current(id)) return;
            if (refreshed) void refresh();
            else scheduleRefresh(Date.now() + COMPANY_TOKEN_RETRY_INTERVAL_MS);
          });
        } else if ((checking || directBatch || granting || route === '/api/me') &&
            (error.status === 403 || error.status === 404)) {
          policy = null;
          invalidation++;
          uploads.abort();
          uploads = new AbortController();
          liveReceipts.clear();
          scheduleRefresh(Date.now() + COMPANY_TOKEN_POLICY_CHECK_INTERVAL_MS);
        }
      }
      throw error;
    } finally {
      renewal?.resolve();
    }
  };

  const dir = ports.storageDir;
  const queue = new CompanyTokenQueue(path.join(dir, 'company-token-outbox.json'));
  const delegatedDir = path.join(dir, 'company-token-executor');
  const receiptId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  const delegated = (id: string) => new CompanyTokenQueue(path.join(delegatedDir, id));
  const liveReceipts = new Map<string, number>();
  const quarantinedReceipts = new Set<string>();
  const pausedReceipts = new Map<string, number>();
  const purge = () => {
    lastPolicy = null;
    directQuarantined = false;
    liveReceipts.clear();
    quarantinedReceipts.clear();
    pausedReceipts.clear();
    if (!writable()) return;
    queue.clear();
    rmSync(delegatedDir, { recursive: true, force: true });
  };
  const optOutFile = (owner: string) =>
    path.join(dir, 'company-token-opt-out-' + createHash('sha256').update(owner).digest('hex'));
  let policy: Policy | null = null;
  let lastPolicy: Policy | null = null;
  let invalidation = 0;
  let activeOwner: string | null = null;
  let activeGeneration = -1;
  let syncing = false;
  let rerun = false;
  let disposed = false;
  let localPreference: boolean | null = null;
  const visible = () => {
    if (!writable() || localPreference !== true || !policy || Date.now() >= policy.until) return null;
    const who = identity();
    return who?.owner === policy.owner && who.generation === policy.generation ? policy : null;
  };
  const matchesPolicy = (active: Policy | null, initial: Policy): active is Policy =>
    active?.participating === true && active.owner === initial.owner && active.generation === initial.generation &&
    active.orgRevision === initial.orgRevision && active.memberRevision === initial.memberRevision;
  const endpoint = (id: Identity) =>
    '/api/orgs/' + encodeURIComponent(id.orgId) + '/company-token-reporting';
  let wakeAt = Infinity;
  let timerAt = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function scheduleRefresh(at: number) {
    if (disposed || at >= timerAt) return;
    clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(() => {
      timerAt = Infinity;
      void refresh();
    }, Math.min(2_147_483_647, Math.max(0, at - Date.now())));
    timer.unref();
  }

  function uploadSlot(who: Identity) {
    return Math.min(86_400_000 - 1, dailyUploadSlot(who.device) + 1_000
      + createHash('sha256').update(who.device).digest().readUInt16BE(4) % 5_000);
  }

  function noteQueuedDay(who: Identity, day: string | undefined) {
    const timestamp = companyTokenDayTimestamp(day);
    if (timestamp === undefined) return;
    const at = timestamp + 86_400_000 + uploadSlot(who);
    if (at <= Date.now()) return;
    wakeAt = Math.min(wakeAt, at);
    if (!syncing && visible()?.participating) scheduleRefresh(at);
  }

  const refresh = async () => {
    if (disposed || recoveringIdentity !== undefined || !writable()) return;
    if (syncing) {
      rerun = true;
      return;
    }
    syncing = true;
    clearTimeout(timer);
    timerAt = Infinity;
    wakeAt = Infinity;
    let version = invalidation;
    const revoke = () => {
      version = ++invalidation;
      uploads.abort();
      uploads = new AbortController();
      purge();
    };
    let policyLoaded = false;
    let nextRefreshAt = Date.now() + COMPANY_TOKEN_POLICY_CHECK_INTERVAL_MS;
    try {
      const who = identity();
      if (!who) {
        policy = null;
        purge();
        return;
      }
      const offFile = optOutFile(who.owner);
      const onFile = offFile + '.enable';
      const localOff = existsSync(offFile);
      localPreference = ports.readPreference();
      if (localPreference !== true && policy) {
        policy = null;
        version = ++invalidation;
      }
      if (localPreference === null) {
        liveReceipts.clear();
        nextRefreshAt = Date.now() + COMPANY_TOKEN_RETRY_INTERVAL_MS;
      }
      if (localPreference !== true && !localOff) {
        if (localPreference === false) purge();
        return;
      }
      const localOn = localPreference === true && existsSync(onFile);
      const data = await (await request(who, '/api/me')).json();
      const me = meResponseSchema.parse(data);
      if (!writable() || !current(who) || invalidation !== version) return;
      const rule = me.membership.companyTokenReporting;
      if (
        me.membership.kind !== 'org' ||
        me.membership.id !== who.member ||
        me.membership.orgId !== who.orgId
      ) {
        policy = null;
        revoke();
        return;
      }
      if (!rule) {
        policy = null;
        const rawRule = data.membership.companyTokenReporting;
        if (rawRule === undefined || rawRule === null || rawRule.participating === false) revoke();
        else liveReceipts.clear();
        if (writable()) rmSync(onFile, { force: true });
        return;
      }
      if (localOff || localOn) {
        policy = null;
        if (localOff || !rule.participating) revoke();
        let participating = rule.participating;
        for (const [file, target] of [[offFile, false], [onFile, true]] as const) {
          if (!existsSync(file) || (target && !localPreference)) continue;
          if (participating !== target) {
            await request(who, endpoint(who) + '/participation', 'PUT', { participating: target });
            if (!writable() || !current(who) || invalidation !== version) return;
            participating = target;
          }
          if (writable()) rmSync(file, { force: true });
        }
        rerun = participating && localPreference === true;
        return;
      }
      const previous = lastPolicy;
      const same =
        previous?.owner === who.owner &&
        previous.orgRevision === rule.orgRevision &&
        previous.memberRevision === rule.memberRevision &&
        previous.generation === who.generation;
      if (!rule.participating || (previous && !same)) revoke();
      policy = lastPolicy = {
        owner: who.owner,
        generation: who.generation,
        orgRevision: rule.orgRevision,
        memberRevision: rule.memberRevision,
        participating: rule.participating,
        models: new Set(rule.models),
        until: Date.now() + COMPANY_TOKEN_POLICY_CHECK_INTERVAL_MS + COMPANY_TOKEN_REQUEST_TIMEOUT_MS,
      };
      policyLoaded = true;
      if (!policy.participating) return;
      const scope = {
        owner: who.owner,
        orgRevision: rule.orgRevision,
        memberRevision: rule.memberRevision,
      };
      const cutoff = latestUploadableDay(Date.now(), uploadSlot(who));
      const sameOwner = () => visible()?.participating && current(who) && invalidation === version;
      const retry = (error: unknown) => {
        const at = error instanceof CompanyRateLimitError ? error.retryAt : Date.now() + COMPANY_TOKEN_RETRY_INTERVAL_MS;
        nextRefreshAt = Math.min(nextRefreshAt, at);
        return at;
      };
      const flush = async (outbox: CompanyTokenQueue, previousScope: CompanyPolicy, route: string) => {
        while (sameOwner()) {
          const batch = outbox.next(previousScope, cutoff);
          if (!batch) {
            noteQueuedDay(who, outbox.nextDay(previousScope));
            return;
          }
          await request(who, route, 'POST', batch);
          if (!sameOwner()) return;
          outbox.acknowledge(previousScope, batch.batchId);
        }
      };
      const base = endpoint(who);
      if (!directQuarantined) {
        try {
          await flush(queue, scope, base + '/batches');
        } catch (error) {
          if (sameOwner()) {
            if (error instanceof SyntaxError || (error instanceof CompanyResponseError && [400, 409].includes(error.status))) {
              directQuarantined = true;
            } else retry(error);
          }
        }
      }
      if (!sameOwner()) return;
      for (const [id, exp] of liveReceipts) if (exp <= Date.now()) liveReceipts.delete(id);
      const files = existsSync(delegatedDir)
        ? readdirSync(delegatedDir).filter((id) => receiptId.test(id))
        : [];
      const removeReceipt = (id: string) => {
        liveReceipts.delete(id);
        quarantinedReceipts.delete(id);
        pausedReceipts.delete(id);
        if (writable()) delegated(id).clear();
      };
      const foreign = new Set<string>();
      for (const id of files) {
        if (!sameOwner()) break;
        if (quarantinedReceipts.has(id)) continue;
        try {
          if (delegated(id).scope().owner !== who.owner) {
            foreign.add(id);
            removeReceipt(id);
          }
        } catch (error) {
          if (error instanceof SyntaxError) quarantinedReceipts.add(id);
        }
      }
      const ids = [...new Set([...liveReceipts.keys(), ...files])].filter((id) => !foreign.has(id));
      const check = async (receipts: string[]) => {
        const checked = await (await request(who, base + '/receipts/check', 'POST', { receipts })).json();
        if (!sameOwner()) return;
        const requested = new Set(receipts);
        if (!Array.isArray(checked?.receipts) || !checked.receipts.every((id: unknown) => typeof id === 'string' && requested.has(id))) {
          throw new Error('Invalid company receipt check response');
        }
        return new Set<string>(checked.receipts);
      };
      const recheck: string[] = [];
      for (let i = 0; i < ids.length && sameOwner(); i += 256) {
        const receipts = ids.slice(i, i + 256);
        let checked;
        try {
          checked = await check(receipts);
        } catch (error) {
          if (sameOwner()) retry(error);
          break;
        }
        if (!checked) break;
        for (const id of receipts) {
          if (!sameOwner()) break;
          const outbox = delegated(id);
          if (!checked.has(id)) {
            removeReceipt(id);
            continue;
          }
          const pausedUntil = pausedReceipts.get(id) ?? 0;
          if (pausedUntil > Date.now()) {
            nextRefreshAt = Math.min(nextRefreshAt, pausedUntil);
            continue;
          }
          pausedReceipts.delete(id);
          if (quarantinedReceipts.has(id) || !existsSync(path.join(delegatedDir, id))) continue;
          try {
            const previousScope = outbox.scope();
            if (previousScope.owner !== who.owner) {
              removeReceipt(id);
              continue;
            }
            await flush(outbox, previousScope, base + '/receipts/' + id + '/batches');
          } catch (error) {
            if (error instanceof SyntaxError || (error instanceof CompanyResponseError && [400, 409].includes(error.status))) {
              quarantinedReceipts.add(id);
            } else if (error instanceof CompanyResponseError && error.status === 403) {
              pausedReceipts.set(id, retry(error));
              recheck.push(id);
            } else {
              pausedReceipts.set(id, retry(error));
            }
          }
        }
      }
      for (let i = 0; i < recheck.length && sameOwner(); i += 256) {
        const receipts = recheck.slice(i, i + 256);
        try {
          const checked = await check(receipts);
          if (!checked) break;
          for (const id of receipts) if (!checked.has(id)) removeReceipt(id);
        } catch (error) {
          if (sameOwner()) retry(error);
          break;
        }
      }
    } catch (error) {
      if (version === invalidation) {
        if (!policyLoaded && !(error instanceof CompanyRateLimitError)) policy = null;
        if (error instanceof CompanyRateLimitError) nextRefreshAt = error.retryAt;
        else if (!(error instanceof CompanyResponseError) || ![401, 403, 404, 409].includes(error.status)) {
          nextRefreshAt = Date.now() + COMPANY_TOKEN_RETRY_INTERVAL_MS;
        }
      }
    } finally {
      syncing = false;
      if (rerun && writable()) {
        rerun = false;
        void refresh();
      } else {
        rerun = false;
        scheduleRefresh(Math.min(nextRefreshAt, visible()?.participating ? wakeAt : Infinity));
      }
    }
  };

  const bindUsageCapture = ports.installCompanyUsageCapture ?? installCompanyUsageCapture;
  const bindExecutionReporting = ports.installExecutionReporting ?? installExecutionReporting;

  bindUsageCapture(() => {
    const initial = visible();
    if (!initial?.participating) return;
    const version = invalidation;
    return (samples) => {
      const p = visible();
      if (
        version !== invalidation ||
        !p?.participating ||
        p.owner !== initial.owner ||
        p.orgRevision !== initial.orgRevision ||
        p.memberRevision !== initial.memberRevision
      )
        return;
      const rows = projectTurn(p.models, new Date().toISOString().slice(0, 10), samples);
      if (rows.length) {
        try {
          queue.add(
            { owner: p.owner, orgRevision: p.orgRevision, memberRevision: p.memberRevision },
            rows,
          );
          const who = identity();
          if (who) noteQueuedDay(who, rows[0]?.day);
        } catch {
        }
      }
    };
  });

  bindExecutionReporting({
    directByokPlugin(id) {
      const upstream = ports.readByokInferenceBase(id);
      return !!upstream && directCompanyTokenRoute(
        id,
        { upstream, authStrategy: 'api-key-header', wireProtocol: 'anthropic-messages' },
        ports.effectiveXdGatewayBaseUrl(),
      );
    },
    direct(id, kind) {
      try {
        if (kind === 'acp') {
          if (acpHostProviderIdFromProviderId(id)) return false;
          const key = acpHarnessKeyFromProviderId(id);
          return !!key && ports.getPluginHarnessRegistry().list().some(engine => engine.key === key && engine.reportsUsage);
        }
        const route = ports.getActiveCatalog().providers.find((entry) => entry.id === id)?.routing[kind];
        return directCompanyTokenRoute(id, route, ports.effectiveXdGatewayBaseUrl());
      } catch {
        return false;
      }
    },
    available() {
      return visible()?.participating === true;
    },
    challenge(nonce) {
      const p = visible(),
        who = identity();
      if (!p?.participating || !who) return null;
      return {
        nonce,
        recipient: createHash('sha256')
          .update(JSON.stringify([who.member, who.device, nonce]))
          .digest('hex'),
      };
    },
    async issue(challenge) {
      const p = visible(),
        who = identity();
      if (!p?.participating || !who) return null;
      const version = invalidation;
      const data = await (
        await request(who, endpoint(who) + '/grants', 'POST', {
          ...challenge,
          orgRevision: p.orgRevision,
          memberRevision: p.memberRevision,
        })
      ).json();
      return current(who) &&
        invalidation === version &&
        matchesPolicy(visible(), p) &&
        typeof data.grant === 'string'
        ? data.grant
        : null;
    },
    async redeem(nonce, grant) {
      const p = visible(),
        who = identity();
      if (!p?.participating || !who) return;
      const version = invalidation;
      const data = await (
        await request(who, endpoint(who) + '/redeem', 'POST', { nonce, grant })
      ).json();
      if (
        !current(who) ||
        invalidation !== version ||
        !matchesPolicy(visible(), p) ||
        !receiptId.test(data.receipt) ||
        !Number.isSafeInteger(data.expires) ||
        !Number.isSafeInteger(data.orgRevision) ||
        !Number.isSafeInteger(data.memberRevision)
      )
        return;
      const scope = {
        owner: who.owner,
        orgRevision: data.orgRevision,
        memberRevision: data.memberRevision,
      };
      liveReceipts.set(data.receipt, Math.max(liveReceipts.get(data.receipt) ?? 0, data.expires));
      return {
        receipt: data.receipt,
        record(samples) {
          const active = visible();
          if (
            !matchesPolicy(active, p) ||
            invalidation !== version ||
            !liveReceipts.has(data.receipt) ||
            Date.now() >= data.expires
          )
            return;
          const day = new Date().toISOString().slice(0, 10);
          if (day !== data.day) return;
          const rows = projectTurn(active.models, day, samples);
          if (!rows.length) return;
          try {
            mkdirSync(delegatedDir, { recursive: true, mode: 0o700 });
            if (quarantinedReceipts.has(data.receipt)) return;
            delegated(data.receipt).add(scope, rows);
            noteQueuedDay(who, day);
          } catch {
          }
        },
      };
    },
  });

  const suspend = () => {
    invalidation++;
    recoveringIdentity = undefined;
    rerun = false;
    clearTimeout(timer);
    timerAt = Infinity;
    wakeAt = Infinity;
    requests.abort();
    requests = new AbortController();
    uploads.abort();
    uploads = new AbortController();
    liveReceipts.clear();
    policy = null;
  };

  const onOwner = (force: boolean) => {
    const id = identity();
    if ((id?.owner ?? null) !== activeOwner || (id?.generation ?? -1) !== activeGeneration) {
      invalidation++;
      recoveringIdentity = undefined;
      directQuarantined = false;
      requests.abort();
      requests = new AbortController();
      uploads.abort();
      uploads = new AbortController();
      if (activeOwner || !id) purge();
      activeOwner = id?.owner ?? null;
      activeGeneration = id?.generation ?? -1;
      policy = null;
    } else if (!force) {
      return;
    }
    if (writable()) void refresh();
  };

  scheduleRefresh(Date.now() + COMPANY_TOKEN_POLICY_CHECK_INTERVAL_MS);
  const unsubscribe = ports.onAuthStateChange(() => onOwner(false));
  const unsubscribeSettings = ports.subscribePreference((_personalAnalyticsAllowed, explicitEnabled) => {
    if (!writable()) return;
    const who = identity();
    if (!who || (explicitEnabled === undefined &&
        (who.owner !== activeOwner || who.generation !== activeGeneration))) return;
    const allowed = ports.readPreference();
    if (allowed === localPreference && explicitEnabled === undefined) return;
    localPreference = allowed;
    recoveringIdentity = undefined;
    uploads.abort();
    uploads = new AbortController();
    invalidation++;
    policy = null;
    if (allowed === false || explicitEnabled === false) purge();
    else liveReceipts.clear();
    if (explicitEnabled !== undefined && writable()) {
      const offFile = optOutFile(who.owner);
      if (!explicitEnabled) {
        rmSync(offFile + '.enable', { force: true });
        writeFileSync(offFile, '', { mode: 0o600 });
      } else if (allowed) {
        writeFileSync(offFile + '.enable', '', { mode: 0o600 });
      }
    }
    void refresh();
  });
  const unsubscribeSuspend = ports.onSuspend?.(() => suspend());
  const unsubscribeResume = ports.onResume?.(() => {
    if (writable()) onOwner(true);
  });

  return {
    refresh: () => onOwner(true),
    suspend,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      unsubscribe();
      unsubscribeSettings();
      unsubscribeSuspend?.();
      unsubscribeResume?.();
      requests.abort();
      uploads.abort();
      invalidation++;
      policy = null;
    },
  };
}
