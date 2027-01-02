import { lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { GIT_REVIEW_REMOTE_OP_CHANNEL, isScopedPeer, parseSharedTaskPeer } from '@cindy/device-link';
import { getSensitiveMediaBlocklist } from '@cindy/file-browser-core';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import type { createInboundDispatch } from '../../../desktop/src/main/device-link/dispatch.js';
import type { createRemoteControlAccess } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { captureSharedTaskPeer, sharedTaskWorkdirGeneration } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { remoteVisibleSessionSql } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createIpcError, isIpcErrorCode, type IpcErrorCode } from '../../../desktop/src/shared/ipc-errors.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import {
  SSH_REVIEW_UNAVAILABLE,
  type GitReviewRemoteOpArgs,
  type GitReviewRemoteOpResult,
} from '../../../desktop/src/main/git-review/reviewWriteCommandsCore.js';
import {
  createGuestReviewVisibility,
  filterGuestReviewFileDiff as filterSharedGuestReviewFileDiff,
  recountReviewStatus,
  type GuestReviewVisibility,
} from '../../../desktop/src/main/git-review/guestReviewCore.js';
import { summarizeDiffEntries } from '../../../desktop/src/shared/gitReviewCapped.js';
import type {
  FileDiff,
  ReviewCappedDiffData,
  ReviewData,
  ReviewFileDiffData,
  ReviewScope,
  ReviewStatus,
} from '../../../desktop/src/shared/gitReviewWire.js';
import {
  foldProfilePath,
  isProfileWorkspaceDir,
  matchInsidePaths,
  OWN_SHARE,
  resolveKnownProfileDirs,
  resolveRealTarget,
  SYSTEM_ALIASES,
} from './deviceProfileBoundary.js';
import type { GitReviewSshPool } from './git-review-ssh.js';

export type DeviceReviewAuthority = {
  dispatch: Pick<ReturnType<typeof createInboundDispatch>, 'captureInboundController' | 'remoteInvokeEpoch'>;
  access: Pick<ReturnType<typeof createRemoteControlAccess>,
    'isControllerAccessAllowed' | 'deviceAccessGeneration' | 'remoteControlAccessGeneration'>;
  readDeviceLinkSettings(): { remoteControlEnabled: boolean };
  controllerAllowed(peer: string): boolean;
};

export type ReviewPool = Pick<GitReviewSshPool, 'get' | 'captureAdmission'> & {
  assertReplyIdentity(): void;
  captureTarget(id: string): Promise<() => void>;
};

export type DeviceReviewSource = {
  profileDir: string;
  lease: AdmissionLease & { assertDeliveryCurrent?(): void };
  current(): boolean;
  held(): boolean;
  holdGeneration(): number;
  pool(): ReviewPool | null;
};

export function denyDeviceRead(): never {
  throwIpcError('PERMISSION_DENIED', 'Remote Git review is not authorized');
}

type SharedTask = NonNullable<ReturnType<typeof captureSharedTaskPeer>>;

export function captureDeviceController(ports: DeviceReviewAuthority, peer: string, channel: string,
  admits: (shared: SharedTask) => boolean, shared = captureSharedTaskPeer(peer)) {
  const guest = parseSharedTaskPeer(peer);
  if (!peer || ((isScopedPeer(peer) || shared) && (!shared || guest?.role !== 'guest'))) denyDeviceRead();
  const device = guest?.deviceId ?? peer;
  const { dispatch, access } = ports;
  const link = dispatch.captureInboundController(peer);
  const epoch = dispatch.remoteInvokeEpoch(peer);
  const global = access.remoteControlAccessGeneration();
  const version = access.deviceAccessGeneration(device);
  const scoped = access.deviceAccessGeneration(peer);
  const assertCurrent = () => {
    if (!link() || dispatch.remoteInvokeEpoch(peer) !== epoch || !ports.readDeviceLinkSettings().remoteControlEnabled ||
        access.remoteControlAccessGeneration() !== global || access.deviceAccessGeneration(device) !== version ||
        access.deviceAccessGeneration(peer) !== scoped || !access.isControllerAccessAllowed(device) ||
        !access.isControllerAccessAllowed(peer)) denyDeviceRead();
    if (!shared) {
      if (!ports.controllerAllowed(peer)) denyDeviceRead();
      return;
    }
    const { author } = shared;
    if (guest?.role !== 'guest' || !shared.isCurrent() || !shared.authorize('file.read') || author.memberId !== guest.memberId ||
        author.sharedTaskId !== guest.sharedTaskId || !admits(shared)) denyDeviceRead();
  };
  assertCurrent();
  return {
    assertCurrent,
    assertInvocation() {
      assertCurrent();
      const origin = getDeviceLinkInvokeContext();
      if (origin?.controllerDeviceId !== peer || origin.channel !== channel ||
          !!shared !== !!origin.sharedTask) denyDeviceRead();
      if (shared && (origin.sharedTask?.author.accountId !== shared.author.accountId ||
          origin.sharedTask.author.memberId !== shared.author.memberId ||
          origin.sharedTask.author.sharedTaskId !== shared.author.sharedTaskId ||
          origin.sharedTask.author.sessionId !== shared.author.sessionId)) denyDeviceRead();
    },
  };
}

export function captureReviewController(ports: DeviceReviewAuthority, peer: string, args: GitReviewRemoteOpArgs,
  shared = captureSharedTaskPeer(peer)) {
  return captureDeviceController(ports, peer, GIT_REVIEW_REMOTE_OP_CHANNEL, ({ author }) => {
    const query = args?.payload as { sessionId?: unknown; source?: unknown } | undefined;
    return author.sessionId === query?.sessionId &&
      (args.op === 'get' || (args.op === 'file-diff' && (query.source === 'staged' || query.source === 'unstaged')));
  }, shared);
}

type Row = {
  ssh: string | null;
  working: string | null;
  project: string | null;
  worktree: string | null;
  created: number;
  cleared: number | null;
  bot: string | null;
  source: string;
};

const visible = `SELECT remote_host_id AS ssh, working_dir AS working, project_dir AS project,
  worktree_path AS worktree, created_at AS created, cleared_at AS cleared, source,
  (SELECT bot_id FROM bot_session_links WHERE session_id = sessions.id LIMIT 1) AS bot FROM sessions
  WHERE id = ? AND hidden_at IS NULL AND ${remoteVisibleSessionSql('sessions')}`;

function pathStamp(file: string, directory: boolean) {
  if (!path.isAbsolute(file)) denyDeviceRead();
  const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!entry) return null;
  const target = realpathSync.native(file);
  const stat = entry.isSymbolicLink() ? statSync(target, { bigint: true }) : entry;
  if (!stat.ino || (directory && !stat.isDirectory())) denyDeviceRead();
  return [target, entry.dev, entry.ino, stat.dev, stat.ino, stat.birthtimeNs,
    stat.isDirectory() ? '' : stat.ctimeNs].join('/');
}

function localReviewPaths(row: Row, profile: string) {
  const stamps = new Map<string, () => void>();
  function remember(file: string, directory: boolean) {
    if (stamps.has(file)) return;
    const stamp = pathStamp(file, directory);
    stamps.set(file, () => { if (pathStamp(file, directory) !== stamp) denyDeviceRead(); });
  }
  remember(path.join(profile, 'worktrees.json'), false);
  function root(dir: string) {
    remember(dir, true);
    remember(path.join(dir, '.git'), false);
  }
  for (const dir of [row.working, row.project, row.worktree]) if (dir) root(dir);
  return { root, check() { for (const check of stamps.values()) check(); } };
}

export function captureDeviceReview(
  source: DeviceReviewSource, checkController: () => void, signal: AbortSignal, sessionId: string,
) {
  const owner = getActiveDataOwnerPushStamp();
  const snapshot = getCurrentDbClientSnapshot();
  const lease = source.lease;
  const generation = source.holdGeneration();
  if (source.held()) denyDeviceRead();
  lease.assertCurrent();
  const workdir = sharedTaskWorkdirGeneration(sessionId);
  if (!snapshot || !owner.dataOwnerId || owner.dataOwnerId !== snapshot.userId) denyDeviceRead();
  function read() {
    signal.throwIfAborted();
    checkController();
    if (!source.current() || !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp()) ||
        isAppSessionBoundaryPending() || getCurrentDbClientSnapshot() !== snapshot ||
        sharedTaskWorkdirGeneration(sessionId) !== workdir) denyDeviceRead();
    if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
    else lease.assertCurrent();
    const value = snapshot?.client.withMemberDatabase?.(db =>
      db.prepare<[string], Row>(visible).get(sessionId));
    if (!value) throwIpcError('NOT_FOUND', 'Session does not exist');
    return value;
  }
  const row = read();
  if (row.ssh !== null && (!row.ssh?.trim() || !row.working || !path.posix.isAbsolute(row.working))) denyDeviceRead();
  const stamp = JSON.stringify(row);
  const local = row.ssh === null ? localReviewPaths(row, source.profileDir) : null;
  const pool = local ? null : source.pool();
  const host = row.ssh ? pool?.get(row.ssh) : null;
  let target: (() => void) | undefined;
  function check() {
    if (JSON.stringify(read()) !== stamp) denyDeviceRead();
    if (local) local.check();
    else if (pool) {
      if (source.pool() !== pool || !row.ssh || pool.get(row.ssh) !== host) denyDeviceRead();
      pool.assertReplyIdentity();
      target?.();
    }
  }
  function before() {
    check();
    if (source.held() || source.holdGeneration() !== generation) denyDeviceRead();
    lease.assertCurrent();
  }
  before();
  const admitted = pool?.captureAdmission();
  const captured = row.ssh && host?.getStatus() === 'ready' && pool
    ? pool.captureTarget(row.ssh).catch(() => null) : null;
  return {
    owner, check, before, sshId: row.ssh,
    async prepare(): Promise<GitReviewSshPool | null> {
      before();
      if (local) return null;
      if (!row.ssh || !pool || !host || !admitted || !captured || host.getStatus() !== 'ready') {
        throwIpcError('SSH_NOT_CONNECTED', 'SSH workspace review is unavailable on the controlled device');
      }
      target = await captured ?? denyDeviceRead();
      admitted();
      before();
      return {
        get: id => id === row.ssh ? pool.get(id) : undefined,
        captureAdmission() {
          before();
          return () => { admitted(); before(); };
        },
        async connectForCatalog(id, requestSignal) {
          requestSignal?.throwIfAborted();
          before();
          if (id !== row.ssh || pool.get(id) !== host || host.getStatus() !== 'ready') denyDeviceRead();
          return host;
        },
      };
    },
    bindDirectory(dir: string) {
      check();
      if (!local) denyDeviceRead();
      local.root(dir);
    },
  };
}

const log = createLogger('host-guest-review');
const GUEST_REVIEW_READ_ERROR = 'Git review could not be read';
const FIXED_GUEST_REVIEW_TEXTS = new Set([
  SSH_REVIEW_UNAVAILABLE,
  'SSH workspace review could not connect to the remote host',
  'SSH is not available on this Host',
  'SSH review host is not available',
  'SSH review target changed',
  'The SSH connection changed',
  'SSH workspace review requires an absolute remote working directory',
  'Cannot isolate shared Git review',
  'Remote Git returned an invalid binary response',
  'Remote Git review request was cancelled',
  'Remote Git review is not authorized',
  'Shared review workspace unavailable',
  'Repository is outside this account projects',
  'No active account owns this request',
  'Git request belongs to an inactive account',
  'Git review read exceeded its time budget',
  'Session does not exist',
  'Unable to verify Git review session',
  'ignoreWhitespace must be a boolean',
  'path is required',
  'path is invalid',
  'oldPath must be a string',
  'oldPath is invalid',
]);
const GUEST_REPORT_INTERVAL_MS = 60_000;
const nextGuestReportAt = new Map<string, number>();

function reportGuestFailure(message: string, details: { count: number } | { code: IpcErrorCode }): void {
  const now = performance.now();
  if (now < (nextGuestReportAt.get(message) ?? 0)) return;
  nextGuestReportAt.set(message, now + GUEST_REPORT_INTERVAL_MS);
  log.warn(message, details);
}

function isFixedReviewMessage(message: string): boolean {
  let text = message;
  for (;;) {
    const prefix = /^\[([A-Z][A-Z0-9_]*)\] /.exec(text);
    if (!prefix || !(isIpcErrorCode(prefix[1]) || prefix[1] === 'SSH_UNAVAILABLE')) return FIXED_GUEST_REVIEW_TEXTS.has(text);
    text = text.slice(prefix[0].length);
  }
}

function reviewErrorCode(message: string): IpcErrorCode {
  const code = /^\[([A-Z][A-Z0-9_]*)\]/.exec(message)?.[1];
  return isIpcErrorCode(code) ? code : 'INTERNAL';
}

function withoutRawDiffErrors(diffs: readonly FileDiff[]): FileDiff[] {
  let replaced = 0;
  const safe = diffs.map(diff => {
    if (diff.kind !== 'unrenderable') return diff;
    if (diff.error !== null) replaced++;
    return { ...diff, error: null, index: { oldOid: null, newOid: null } };
  });
  if (replaced > 0) reportGuestFailure('guest review could not read some diffs', { count: replaced });
  return safe;
}

function guestReviewScope(scope: ReviewScope): ReviewScope {
  return { ...scope, workdir: null, worktreePath: null, workingDir: null, repoRoot: null, resolutionChain: [] };
}

export function guestReviewResult<T extends ReviewData | ReviewFileDiffData>(result: T): T {
  const scoped = { ...result, scope: guestReviewScope(result.scope) };
  if (!('status' in scoped) || !scoped.status) return scoped;
  const { status } = scoped;
  return {
    ...scoped,
    status: {
      ...status,
      scope: guestReviewScope(status.scope),
      inProgress: status.inProgress.map(state => ({ ...state, path: '' })),
    },
  };
}

export function guestReviewReply(reply: GitReviewRemoteOpResult): GitReviewRemoteOpResult {
  if (reply.ok || !('message' in reply)) return reply;
  if (isFixedReviewMessage(reply.message)) return reply;
  return { ok: false, message: createIpcError(reviewErrorCode(reply.message), GUEST_REVIEW_READ_ERROR).message };
}

export function throwGuestReviewError(error: unknown, signal: AbortSignal): never {
  const message = error instanceof Error ? error.message : String(error);
  if (isFixedReviewMessage(message)) throw error;
  const code = reviewErrorCode(message);
  if (!signal.aborted) reportGuestFailure('guest review failed', { code });
  throwIpcError(code, GUEST_REVIEW_READ_ERROR);
}

export {
  canGuestReadReviewFileDiff, filterGuestReviewStatus, type GuestReviewVisibility,
} from '../../../desktop/src/main/git-review/guestReviewCore.js';

export async function openGuestReviewVisibility(
  scope: ReviewScope,
  options?: { profileDir?: string; ownerId?: string | null },
): Promise<GuestReviewVisibility> {
  return createGuestReviewVisibility(scope, {
    resolveRealTarget, matchInsidePaths, showsGitOnlyChanges: false,
    async openPlaces({ repoRoot, workingDir, workdir }) {
      const homeRaw = homedir();
      const sensitive = getSensitiveMediaBlocklist();
      const realDir = (dir: string) => resolveRealTarget(path.resolve(dir.replace(/^~(?=$|[\\/])/, homeRaw)));
      const [root, realRepoRoot, home, profiles, realSensitive] = await Promise.all([
        realDir(workingDir ?? workdir ?? repoRoot),
        realDir(repoRoot),
        resolveRealTarget(homeRaw),
        resolveKnownProfileDirs(options?.profileDir),
        Promise.all(sensitive.map(entry => resolveRealTarget(entry).catch(() => entry))),
      ]);
      const ownerId = options?.ownerId !== undefined ? options.ownerId : getActiveAppSession().dataOwnerId;
      const homes = [homeRaw, home].map(foldProfilePath);
      const always = [...new Set([...sensitive, ...realSensitive])]
        .filter(entry => !homes.includes(foldProfilePath(entry)))
        .concat(SYSTEM_ALIASES);
      const around = profiles.filter(profile => isProfileWorkspaceDir(profile, root, ownerId));
      const inRoot = matchInsidePaths([root]);
      const inKept = matchInsidePaths([...always, ...profiles.filter(profile => !around.includes(profile))]);
      const inAround = matchInsidePaths(around);
      return {
        repoRoot: realRepoRoot,
        hides: file => OWN_SHARE?.test(file) === true || inKept(file) || (inAround(file) && !inRoot(file)),
      };
    },
  });
}

async function filterCappedDiffData(
  capped: ReviewCappedDiffData | null,
  visibility: GuestReviewVisibility,
  hiddenPaths: Set<string>,
): Promise<ReviewCappedDiffData | null> {
  if (!capped) return null;
  const allowed = await Promise.all(capped.files.map(file => visibility.allowsFile(file)));
  const files = capped.files.filter((file, index) => {
    if (allowed[index]) return true;
    hiddenPaths.add(file.path);
    return false;
  });
  if (files.length === 0) return null;
  return {
    ...capped,
    stats: summarizeDiffEntries(files),
    files,
  };
}

export async function filterGuestReviewDiffs(
  status: ReviewStatus,
  diffs: ReviewData['diffs'],
  visibility: GuestReviewVisibility,
): Promise<ReviewData['diffs']> {
  const hiddenPaths = new Set<string>();
  const [stagedAllowed, unstagedAllowed, cappedStaged, cappedUnstaged] = await Promise.all([
    Promise.all(diffs.staged.map(diff => visibility.allowsFile(diff))),
    Promise.all(diffs.unstaged.map(diff => visibility.allowsFile(diff))),
    filterCappedDiffData(diffs.capped?.staged ?? null, visibility, hiddenPaths),
    filterCappedDiffData(diffs.capped?.unstaged ?? null, visibility, hiddenPaths),
  ]);
  for (let index = 0; index < diffs.staged.length; index += 1) {
    if (!stagedAllowed[index]) hiddenPaths.add(diffs.staged[index]!.path);
  }
  for (let index = 0; index < diffs.unstaged.length; index += 1) {
    if (!unstagedAllowed[index]) hiddenPaths.add(diffs.unstaged[index]!.path);
  }
  const staged = withoutRawDiffErrors(
    diffs.staged.filter((diff, index) => stagedAllowed[index] && !hiddenPaths.has(diff.path)));
  const unstaged = withoutRawDiffErrors(
    diffs.unstaged.filter((diff, index) => unstagedAllowed[index] && !hiddenPaths.has(diff.path)));
  if (hiddenPaths.size > 0) {
    status.files = status.files.filter(file => !hiddenPaths.has(file.path));
    recountReviewStatus(status);
  }
  return diffs.capped
    ? {
        staged,
        unstaged,
        capped: {
          staged: cappedStaged,
          unstaged: cappedUnstaged,
        },
      }
    : {
        staged,
        unstaged,
      };
}

export async function filterGuestReviewFileDiff(
  ...args: Parameters<typeof filterSharedGuestReviewFileDiff>
): Promise<ReviewFileDiffData> {
  const shown = await filterSharedGuestReviewFileDiff(...args);
  return shown.diff ? { ...shown, diff: withoutRawDiffErrors([shown.diff])[0]! } : shown;
}
