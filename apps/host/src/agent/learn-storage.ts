import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { LearnRunStore } from '../../../desktop/src/main/learn-host/runStoreCore.js';
import { createLearnStaging } from '../../../desktop/src/main/learn-host/stagingCore.js';
import { isSafeSessionPathSegment } from '../../../desktop/src/main/sessionIds.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from './provisional-session-commit.js';

type StagingDeps = Parameters<typeof createLearnStaging>[0];
type LearnLog = StagingDeps['log'];
export interface HostLearnStorageDeps extends HostTaskWriteAdmissionDeps {
  profileDir: string;
  getDatabase(): CurrentDbClientSnapshot | null;
  log: LearnLog;
  maskPath(value: string): string;
}

function assertNoLinks(root: string, target: string): void {
  const relative = path.relative(root, target);
  const segments = relative.split(path.sep);
  if (path.isAbsolute(relative) || segments[0] === '..') {
    throwIpcError('INVALID_PARAMS', 'Learn path is outside its storage directory');
  }
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throwIpcError('PERMISSION_DENIED', 'Learn storage does not follow links');
    if (!stat) break;
  }
}

type LearnStorage = NonNullable<ReturnType<typeof captureHostLearnStorage>>;

/** One writer and one in-memory view of its committed runs for each live account. */
export function createHostLearnStorage(deps: HostLearnStorageDeps) {
  let writer: LearnStorage | null = null;
  function retire() {
    writer?.retire();
    writer = null;
  }
  function existing(owner: HostIpcOwnerStamp) {
    return writer?.isCurrentWriter(owner) ? writer : null;
  }
  return {
    async list(owner: HostIpcOwnerStamp) {
      const scope = existing(owner) ?? captureHostLearnStorage(deps, owner);
      return scope ? { runs: await scope.list(), ready: true } : { runs: [], ready: false };
    },
    writer(owner: HostIpcOwnerStamp) {
      const current = existing(owner);
      if (current) {
        current.assertWrite();
        return current;
      }
      const scope = captureHostLearnStorage(deps, owner);
      if (!scope) throwIpcError('PRECONDITION_FAILED', 'Learn account is not ready');
      scope.assertWrite();
      retire();
      writer = scope;
      return scope;
    },
    retire,
  };
}

export function captureHostLearnStorage(deps: HostLearnStorageDeps, owner: HostIpcOwnerStamp) {
  const database = deps.getDatabase();
  const ownerId = owner.dataOwnerId;
  const assertRead = () => {
    if (deps.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(owner, deps.readOwnerStamp())
      || deps.getDatabase() !== database) {
      throwIpcError('OWNER_CHANGED', 'Active Learn account changed');
    }
  };
  assertRead();
  if (!ownerId || database?.userId !== ownerId) return null;
  const generation = deps.profileHoldGeneration();
  const admitWrite = captureHostTaskWriteAdmission(deps, { owner });
  // A read scope created during Desktop ownership may cache its snapshot.
  // Releasing the hold requires a fresh writer scope and a fresh load.
  let createdWhileReadOnly = false;
  let retired = false;
  try { deps.assertWritable(); } catch { createdWhileReadOnly = true; }
  const assertWrite = () => {
    assertRead();
    admitWrite();
    if (retired || createdWhileReadOnly) throwIpcError('PRECONDITION_FAILED', 'Learn storage has no write lease');
  };

  const profile = path.resolve(deps.profileDir);
  const root = ownerScopedPath(profile, ownerId, 'learn');
  const file = path.join(root, 'runs.json');
  const stagingRoot = path.join(root, 'staging');
  const store = new LearnRunStore({
    read: async () => {
      assertRead();
      assertNoLinks(profile, file);
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
      const handle = await fs.promises.open(file, flags);
      try {
        if (!(await handle.stat()).isFile()) throw new Error('Learn run store is not a regular file');
        return await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    },
    warn: (...args) => deps.log.warn(...args),
    commit: payload => {
      const text = JSON.stringify(payload, null, 2);
      const temporary = `${file}.${randomUUID()}.tmp`;
      assertNoLinks(profile, file);
      assertWrite();
      fs.mkdirSync(root, { recursive: true });
      try {
        fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
        fs.renameSync(temporary, file);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    },
  });
  const verifyStagingPath = (target: string) => {
    assertRead();
    assertNoLinks(profile, stagingRoot);
    assertNoLinks(stagingRoot, target);
  };
  const staging = createLearnStaging({
    root: () => {
      assertRead();
      assertNoLinks(profile, stagingRoot);
      return stagingRoot;
    },
    dirForRun: runId => {
      if (!runId || !isSafeSessionPathSegment(runId)) {
        throwIpcError('INVALID_PARAMS', 'Learn run id is not a safe path segment');
      }
      const directory = path.join(stagingRoot, runId);
      verifyStagingPath(directory);
      return directory;
    },
    mutations: {
      mkdir: async (directory, options) => {
        verifyStagingPath(directory);
        assertWrite();
        fs.mkdirSync(directory, options);
      },
      rm: async (target, options) => {
        verifyStagingPath(target);
        assertWrite();
        fs.rmSync(target, options);
      },
      rename: async (from, to) => {
        verifyStagingPath(from);
        verifyStagingPath(to);
        assertWrite();
        fs.renameSync(from, to);
      },
      writeFile: async (target, text, encoding) => {
        verifyStagingPath(target);
        assertWrite();
        fs.writeFileSync(target, text, encoding);
      },
    },
    log: deps.log,
    maskPath: value => deps.maskPath(value),
  });
  return {
    ownerId, owner, database, root, store, staging, assertRead, assertWrite, verifyStagingPath,
    isCurrentWriter(ingress: HostIpcOwnerStamp) {
      return !retired && !deps.isOwnerBoundaryPending() && database === deps.getDatabase()
        && generation === deps.profileHoldGeneration() && matchesHostIpcOwnerStamp(owner, ingress)
        && matchesHostIpcOwnerStamp(ingress, deps.readOwnerStamp());
    },
    retire() { retired = true; },
    async list() {
      await store.load();
      assertRead();
      return store.list().filter(run => !(run.dataOwnerId ?? run.ownerUserId)
        || (run.dataOwnerId ?? run.ownerUserId) === ownerId);
    },
  };
}
