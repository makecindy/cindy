import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { getAppCapabilities } from '../../../../desktop/src/main/appCapabilities.js';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { canUseGithubHostCredentials } from '../../../../desktop/src/main/cindy-brain/GhostManager.js';
import { getSharedGhCliTokenSource } from '../../../../desktop/src/main/git-context/ghCliTokenSource.js';
import { CINDY_GITHUB_GHOST_ID, CINDY_GITHUB_SECRET_KEY } from '../../../../desktop/src/main/github-issue/githubUserIssueSubmitter.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { readBoundedFileNoFollowSyncWithStat } from '../../../../desktop/src/main/utils/readBoundedFile.js';
import { isMyIssueUrl, type SubmittedIssueRecord } from '../../../../desktop/src/shared/myIssues.js';
import { installedGhostStoragePart, resolveInstalledGhost } from '../../../../desktop/src/shared/pluginIdentity.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { hostOutbound } from '../../outbound.mjs';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import type { createHostServerApi } from '../../server-api.js';
import { createMyIssuesSource } from '../m9/myIssuesSource.js';
import { captureSessionRequest, type SessionRequestPorts, type SessionRequestScope } from './helpAskRuntime.js';

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;
interface IssuesPorts extends SessionRequestPorts {
  plugins(): Pick<Plugins, 'readOnlyRoster' | 'callTool' | 'current' | 'ownerId' | 'profileDir'> & {
    manager: Pick<Plugins['manager'], 'isReadOnlyRosterTargetCurrent'>;
    secret: Pick<Plugins['secret'], 'ghostSecretSaved'>;
  } | null;
  platformBaseUrl(): string;
  serverApi: ReturnType<typeof createHostServerApi>;
}

export function readSubmittedIssues(directory: string): SubmittedIssueRecord[] {
  let issues: unknown;
  try {
    const file = readBoundedFileNoFollowSyncWithStat(path.join(directory, 'submitted-issues.json'),
      4 * 1024 * 1024, { containWithin: directory });
    if (!file || file.stat.nlink !== 1n) return [];
    issues = JSON.parse(file.bytes.toString('utf8'))?.issues;
  } catch { return []; }
  if (!Array.isArray(issues)) return [];
  const valid = issues.filter((r): r is SubmittedIssueRecord => r && typeof r === 'object'
    && Number.isInteger(r.number) && r.number > 0 && typeof r.url === 'string' && isMyIssueUrl(r.url, r.number)
    && typeof r.title === 'string' && (r.type === 'bug' || r.type === 'feature')
    && typeof r.submittedAt === 'string' && Number.isFinite(Date.parse(r.submittedAt))
    && (r.identity === 'github-user' || r.identity === 'platform'));
  valid.sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt));
  const records = new Map<number, SubmittedIssueRecord>();
  for (const entry of valid) {
    if (!records.has(entry.number)) records.set(entry.number, entry);
    if (records.size === 500) break;
  }
  return [...records.values()];
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original issue service unavailable');
}

function github(plugins: NonNullable<ReturnType<IssuesPorts['plugins']>>) {
  const roster = plugins.readOnlyRoster();
  const match = resolveInstalledGhost(roster.ghosts, CINDY_GITHUB_GHOST_ID);
  if (match.status !== 'unique') return null;
  const id = installedGhostStoragePart(match.ghost);
  const ghost = roster.lookup(id);
  if (!ghost?.enabled || ghost.manifest.id !== CINDY_GITHUB_GHOST_ID || ghost.approval?.state !== 'approved'
      || (ghost.namespace !== null && !(ghost.namespace === undefined && ghost.namespaceState === 'pending'))) return null;
  return { id, ghost, revision: ghost.approval.revision, cli: canUseGithubHostCredentials(ghost) };
}

export function createUserIssuesRuntime(ports: IssuesPorts) {
  const owner = getActiveDataOwnerPushStamp();
  const configured = ownerScopedUserDataPath();
  const db = getCurrentDbClientSnapshot();
  const lease = ports.admission() ?? changed();
  const directory = ownerScopedPath(lease.profile, owner.dataOwnerId || changed());
  const plugins = ports.plugins() ?? changed();
  const api = ports.serverApi;
  const endpoint = ports.platformBaseUrl();
  const active = new AsyncLocalStorage<ReturnType<typeof captureSessionRequest>>();
  const write = () => (active.getStore() ?? changed()).write();
  const session = { profile: lease.profile, assertCurrent: write, assertDeliveryCurrent() {
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  } };
  const create = (original: ReturnType<typeof github>) => createMyIssuesSource({
    sessionControl: { profile: lease.profile, current: () => ports.admission() === lease ? session : null },
    holdGeneration: () => ports.holdGeneration(),
    readOwner: getActiveDataOwnerPushStamp,
    snapshotFile: () => path.join(directory, 'my-issues-snapshot.json'),
    runtime: {
      canUseAccountServices: () => getAppCapabilities().canUseCindyAccountServices,
      platformBaseUrl: () => endpoint,
      requestPlatform: (route, init) => api(route, init),
      ghostDeps: () => ({
        resolveInstanceId(_, requested) {
          write();
          const candidate = original;
          if (!candidate || (requested !== undefined && requested !== candidate.id)) return null;
          return candidate.cli || plugins.secret.ghostSecretSaved(candidate.id, CINDY_GITHUB_SECRET_KEY) ? candidate.id : null;
        },
        callGhostTool(request) {
          const current = active.getStore() ?? changed();
          const check = () => {
            current.write();
            const target = github(plugins);
            if (!target || target.id !== request.ghostId || target.revision !== original?.revision) changed();
          };
          check();
          return plugins.callTool({
            ...request,
            signal: current.signal,
            isCurrent: () => {
              try { check(); return true; }
              catch { return false; }
            },
          });
        },
      }),
      ghostSecretSaved(id, key) { write(); return plugins.secret.ghostSecretSaved(id, key); },
      readGhCliToken() { write(); return getSharedGhCliTokenSource().readToken(); },
      fetch: (input, init) => hostOutbound.outboundFetch(input, { ...init, redirect: 'error' }, write),
      readLedger() { write(); return readSubmittedIssues(directory); },
    },
  });
  let queue: { key: string; source: ReturnType<typeof create> } | undefined;
  return (operation: string, ctx: HostIpcHandlerContext, scope: SessionRequestScope) => {
    if (operation !== 'maker:issues:list-mine') return null;
    let original: ReturnType<typeof github> = null;
    let selected: typeof queue;
    const request = captureSessionRequest(ports, ctx, scope, () => {
      const now = getActiveDataOwnerPushStamp();
      if (owner.dataOwnerId !== now.dataOwnerId || owner.ownerGeneration !== now.ownerGeneration ||
          configured !== ownerScopedUserDataPath() || realpathSync.native(configured) !== directory ||
          db !== getCurrentDbClientSnapshot() || lease !== ports.admission() ||
          plugins.ownerId !== owner.dataOwnerId || realpathSync.native(plugins.profileDir) !== lease.profile ||
          plugins !== ports.plugins() || !plugins.current() || api !== ports.serverApi || endpoint !== ports.platformBaseUrl()) changed();
      if ((selected && selected !== queue) || (original && !plugins.manager.isReadOnlyRosterTargetCurrent(original.ghost))) changed();
    });
    original = github(plugins);
    request.write();
    const key = JSON.stringify(original && [original.id, original.ghost.dir, original.revision]);
    if (queue?.key !== key) queue = { key, source: create(original) };
    selected = queue;
    const { source } = selected;
    let used = false;
    return (payload: unknown) => active.run(request, async () => {
      if (used) changed();
      used = true;
      request.write();
      const result = await source[operation]([payload], {
        ...ctx, signal: request.signal, assertCallerAuthorized: request.deliver,
      });
      request.deliver();
      return result;
    });
  };
}
