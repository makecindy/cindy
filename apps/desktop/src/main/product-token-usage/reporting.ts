import { usageBatches, type Participation } from './usageBatchesCore.js';
import { createReportingTasks, sendReportingBatch, type ProductReporter } from './reporterHandoverCore.js';
import { app, net } from 'electron';
import { enrollTokenReporting, reportingWindowId, type TokenEnrollment } from './enrollmentCore.js';
import {
  captureProfileDirectory,
  clearPinnedTokenGrants,
  clearTokenGrants,
  deleteTokenReportingWindow,
  resolveRevocationDbOwner,
  TOKEN_GRANTS_FILE,
} from './revocationCore.js';
import { reportingAccountKey } from './reportingAccountCore.js';
import path from 'node:path';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { getActiveAttachedClientData, resolveAttachedServiceProfile } from '../attachedClientDataCore.js';
import { getActiveAuthRealm, getCurrentUserId, isLocalMode } from '../authManager.js';
import { isAnalyticsAllowed } from '../analytics-settings-store.js';
import { getClientEndpointForRealm } from '../clientEndpointsService.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import {
  getBaseOfficialCatalog,
  getMagpieDiscoveredProviderIds,
} from '../maker-host/active-catalog.js';
import * as auth from '../authManager.js';
import { getResolvedMainLocale } from '../i18n.desktop.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { createLogger } from '../logger.js';
import { normalizeHarness } from './dimensions.js';
import {
  publicModelFamily,
  publicModel,
  readLedger,
  resolveModelFamily,
  type ModelFamily,
} from './ledger.js';

const log = createLogger('product-token-usage');
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const profileDir = () => resolveAttachedServiceProfile(app.getPath('userData'));
const file = () => path.join(profileDir(), TOKEN_GRANTS_FILE);
const load = (repair = true): Record<string, Participation> => JSON.parse(readAtomicFileSync(file(), { repair }) ?? '{}');
function identity() {
  const membershipId = getCurrentUserId();
  return membershipId && !isLocalMode() ? reportingAccountKey(getActiveAuthRealm(), membershipId) : null;
}
let tasks = createReportingTasks();
let delegated = false;
let cleanupRequired: { account: string | null; prepareRevision?: number } | undefined;
function requireRevocation() {
  const account = identity();
  if (cleanupRequired && cleanupRequired.account !== account) throw new Error('Previous revocation is unresolved');
  cleanupRequired = { account };
  return cleanupRequired;
}
let revision = 0;
let active: AbortController | undefined;
let sending = false;
let seenChoices: { owner: string; day: string; models: Set<string> } | undefined;
export function interruptTokenReporting() {
  revision++;
  seenChoices = undefined;
  active?.abort();
}
export function revokeAllTokenReporting() {
  if (delegated || tasks.closed()) throw new Error('Statistics writer retired');
  interruptTokenReporting();
  const dir = profileDir();
  const snapshot = getCurrentDbClientSnapshot();
  const readOwner = () => resolveRevocationDbOwner(getCurrentUserId(), isLocalMode(), isAppSessionBoundaryPending());
  const owner = readOwner();
  if (snapshot && snapshot.userId !== owner) throw new Error('Statistics account changed');
  const hadCleanup = cleanupRequired !== undefined;
  const pending = requireRevocation();
  const verifyScope = () => {
    if (profileDir() !== dir) throw new Error('Statistics profile changed');
    if (snapshot !== getCurrentDbClientSnapshot() || identity() !== pending.account || readOwner() !== owner) {
      throw new Error('Statistics account changed');
    }
  };
  const verifyWritable = () => {
    if (tasks.closed()) throw new Error('Statistics writer retired');
    verifyScope();
  };
  try {
    if (getActiveAttachedClientData()) {
      clearPinnedTokenGrants(captureProfileDirectory(dir), verifyWritable);
    } else {
      clearTokenGrants(path.join(dir, TOKEN_GRANTS_FILE), verifyWritable);
    }
    verifyWritable();
    if (Object.keys(load(false)).length !== 0) throw new Error('Token reporting grants were not cleared');
  } catch (error) {
    if (!hadCleanup && cleanupRequired === pending) cleanupRequired = undefined;
    throw error;
  }
  if (!snapshot) { cleanupRequired = undefined; return; }
  void tasks.run(() => deleteTokenReportingWindow(snapshot.client, verifyScope)).then(
    () => {
      if (pending !== cleanupRequired) return;
      cleanupRequired = undefined;
      if (pending.prepareRevision !== revision) return;
      try {
        verifyScope();
        prepareTokenReporting();
      } catch {
        log.warn('Model usage baseline deferred');
      }
    },
    () => log.warn('Local first-day window cleanup deferred'),
  );
}
let enrollment:
  | {
      owner: string;
      revision: number;
      snapshot: ReturnType<typeof getCurrentDbClientSnapshot>;
      promise: Promise<void>;
    }
  | undefined;
async function ensureBaseline() {
  const owner = identity();
  const snapshot = getCurrentDbClientSnapshot();
  if (cleanupRequired || !owner || !isAnalyticsAllowed() || !snapshot || snapshot.userId !== getCurrentUserId())
    return;
  const dir = profileDir();
  if (load()[owner]?.account?.startsAt) return;
  if (
    enrollment?.owner === owner &&
    enrollment.revision === revision &&
    enrollment.snapshot === snapshot
  )
    return enrollment.promise;
  const version = revision;
  const check = () => {
    if (
      version !== revision ||
      owner !== identity() ||
      snapshot !== getCurrentDbClientSnapshot() ||
      !isAnalyticsAllowed() ||
      profileDir() !== dir
    )
      throw new Error('Token reporting permission changed');
  };
  const promise = enrollTokenReporting(snapshot.client, check).then(value => {
    check();
    storeEnrollment(owner, value, check);
  });
  enrollment = { owner, revision: version, snapshot, promise };
  try {
    await promise;
  } finally {
    if (enrollment?.promise === promise) enrollment = undefined;
  }
}

function storeEnrollment(owner: string, value: TokenEnrollment, beforeWrite?: () => void) {
  const dir = profileDir();
  const target = path.join(dir, TOKEN_GRANTS_FILE);
  const verify = () => {
    beforeWrite?.();
    if (profileDir() !== dir) throw new Error('Statistics profile changed');
  };
  verify();
  const grants = load(false);
  grants[owner] ??= value.legacy;
  grants[owner].account = value.account;
  atomicWriteFileSync(target, JSON.stringify(grants), { beforeWrite: verify });
}

export function prepareTokenReporting() {
  if (delegated || tasks.closed()) return;
  // A settings change can request a fresh baseline while the old window is being deleted.
  if (cleanupRequired) {
    cleanupRequired.prepareRevision = revision;
    return;
  }
  void tasks.run(ensureBaseline).catch(() => log.warn('Model usage baseline deferred'));
}

function encodeChoiceEntry(model: string, harness: string, modelFamily?: ModelFamily) {
  const base = harness === 'unknown' ? model : `h:${harness}:${model}`;
  return modelFamily && modelFamily !== 'other' && modelFamily !== 'unknown' &&
    (model === 'other' || model === 'byok' || modelFamily !== publicModelFamily(model))
    ? `${base}:f:${modelFamily}`
    : base;
}
function hasChoiceEntry(entries: ReadonlySet<string> | readonly string[], entry: string, model: string) {
  const choices = Array.isArray(entries) ? entries : [...entries];
  if (model === 'other' || model === 'byok') return choices.includes(entry);
  const base = entry.replace(/:f:[a-z0-9_-]+$/, '');
  return choices.some((choice) => choice === base || choice.startsWith(`${base}:f:`));
}
export function captureModelChoice(
  rawModel: string,
  rawHarness?: string,
  rawProviderId?: string | null,
  group?: string,
) {
  if (delegated || tasks.closed() || cleanupRequired) return;
  const owner = identity();
  const version = revision;
  const snapshot = getCurrentDbClientSnapshot();
  if (!owner || !snapshot || snapshot.userId !== getCurrentUserId() || !isAnalyticsAllowed())
    return;
  let dir: string;
  try {
    dir = profileDir();
  } catch {
    return;
  }
  const usageDay = day(Date.now());
  const harness = normalizeHarness(rawHarness);
  const choice = rawModel?.trim() || 'unknown';
  const officialCatalog = getBaseOfficialCatalog();
  const dispatchModel = ['auto', 'automatic', 'default'].includes(choice.toLowerCase())
    ? 'auto'
    : publicModel(choice, officialCatalog);
  const magpieOwners = getMagpieDiscoveredProviderIds(rawProviderId).get(choice.toLowerCase());
  const dispatchFamily = resolveModelFamily(choice, dispatchModel, magpieOwners, officialCatalog, group);
  return async (automatic = false) => {
    if (tasks.closed() || cleanupRequired) return;
    await tasks.run(async () => {
      const model = automatic ? 'auto' : dispatchModel;
      const modelFamily: ModelFamily = automatic ? 'cindy' : dispatchFamily;
      const entry = encodeChoiceEntry(model, harness, modelFamily);
      if (version !== revision || !isAnalyticsAllowed() || owner !== identity() || profileDir() !== dir) return;
      if (
        seenChoices?.owner === owner &&
        seenChoices.day === usageDay &&
        hasChoiceEntry(seenChoices.models, entry, model)
      )
        return;
      await ensureBaseline();
      if (
        revision !== version ||
        owner !== identity() ||
        snapshot !== getCurrentDbClientSnapshot() ||
        !isAnalyticsAllowed() ||
        profileDir() !== dir
      )
        return;
      const grants = load();
      const account = grants[owner]?.account;
      if (!account || usageDay < account.day) return;
      const oldest = day(Date.now() - 89 * 86400000);
      for (const d of Object.keys(account.choices)) if (d < oldest) delete account.choices[d];
      const choices = (account.choices[usageDay] ??= []);
      if (!hasChoiceEntry(choices, entry, model)) {
        choices.push(entry);
        atomicWriteFileSync(path.join(dir, TOKEN_GRANTS_FILE), JSON.stringify(grants), { beforeWrite() {
          if (
            version !== revision ||
            snapshot !== getCurrentDbClientSnapshot() ||
            owner !== identity() ||
            !isAnalyticsAllowed() ||
            profileDir() !== dir
          )
            throw new Error('Statistics scope changed');
        } });
      }
      seenChoices = { owner, day: usageDay, models: new Set(choices) };
    });
  };
}

async function report() {
  if (sending || cleanupRequired) return;
  sending = true;
  const cancel = new AbortController();
  active = cancel;
  try {
    const owner = identity();
    if (!owner || !isAnalyticsAllowed()) return;
    const dir = profileDir();
    await ensureBaseline();
    if (cancel.signal.aborted || identity() !== owner || profileDir() !== dir) return;
    const grant = load()[owner];
    const snapshot = getCurrentDbClientSnapshot();
    if (!grant || !snapshot || snapshot.userId !== getCurrentUserId()) return;
    const realm = getActiveAuthRealm();
    const baseUrl = getClientEndpointForRealm(realm, 'modelAccessApiBaseUrl');
    const guard = () => {
      if (
        cancel.signal.aborted ||
        identity() !== owner ||
        snapshot !== getCurrentDbClientSnapshot() ||
        !isAnalyticsAllowed() ||
        profileDir() !== dir ||
        getClientEndpointForRealm(realm, 'modelAccessApiBaseUrl') !== baseUrl
      )
        throw new Error('Profile changed');
    };
    const oldest = day(Date.now() - 89 * 86400000);
    const rows = await readLedger(snapshot.client, grant.day > oldest ? grant.day : oldest);
    const today = day(Date.now());
    const sendBatch = (body: object) => sendReportingBatch({
      auth, locale: getResolvedMainLocale, log,
      fetch: (url, init) => net.fetch(url instanceof URL ? url.href : url, init),
    }, baseUrl, body, cancel.signal, guard);
    const contributionOpts = {
      officialCatalog: getBaseOfficialCatalog(),
      magpieHints: getMagpieDiscoveredProviderIds(),
    };
    for await (const batch of usageBatches(snapshot.client, grant, rows, oldest, today, contributionOpts)) {
      guard();
      await sendBatch(batch.body);
      guard();
      const grants = load();
      batch.acknowledge(grants[owner]);
      atomicWriteFileSync(path.join(dir, TOKEN_GRANTS_FILE), JSON.stringify(grants), { beforeWrite: guard });
    }
  } catch {
    if (!cancel.signal.aborted) log.warn('daily aggregates deferred to next report');
  } finally {
    active = undefined;
    sending = false;
  }
}

export const reportTokenUsage: ProductReporter['report'] = Object.assign(
  async () => { if (!delegated && !tasks.closed()) await tasks.run(report); },
  { control: {
    matches(source: ProductReporter) {
      return source.report === reportTokenUsage && source.prepare === prepareTokenReporting &&
        source.interrupt === interruptTokenReporting && source.revokeAll === revokeAllTokenReporting;
    },
    stop: () => tasks.stop(interruptTokenReporting),
    attach() {
      delegated = true;
      interruptTokenReporting();
    },
    resume(check: () => void) {
      check();
      if (!delegated || !getActiveAttachedClientData() || !tasks.closed() || cleanupRequired || sending || enrollment)
        throw new Error('Statistics drain incomplete');
      tasks = createReportingTasks();
    },
    async dispatch(call: () => Promise<void>, check: () => void) {
      check();
      if (!delegated || !getActiveAttachedClientData() || cleanupRequired || tasks.closed())
        throw new Error('Statistics client unavailable');
      await tasks.run(call);
    },
    profile: profileDir, identity,
    matchesAccount: (user: string | null, snapshot: ReturnType<typeof getCurrentDbClientSnapshot>) =>
      (getCurrentUserId() ?? null) === user && snapshot === getCurrentDbClientSnapshot(),
    clean: () => Object.keys(load(false)).length === 0,
    revoked: () => !!cleanupRequired,
    requireRevocation,
    completeRevocation() { cleanupRequired = undefined; },
    baseline(owner: string) {
      const account = load(false)[owner]?.account;
      return account?.startsAt ? reportingWindowId(account.secret) : null;
    },
    save: storeEnrollment,
  } },
);

export const __testing = {
  async resetAfterQuit() {
    if (process.env.VITEST !== 'true' || !tasks.closed()) throw new Error('Reporter still active');
    await tasks.stop(interruptTokenReporting);
    cleanupRequired = undefined;
    tasks = createReportingTasks();
  },
};
