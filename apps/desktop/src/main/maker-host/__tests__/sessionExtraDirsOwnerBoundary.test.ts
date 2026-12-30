import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { LIBRARY_READ_ROOT } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { libraryGrantRevocationsPath } from '../../cindy-brain/libraryGrantRevocationCore.js';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { sessions } from '../../localDb/schema.js';
import { createSwitchedSessionBootstrap } from '../../maker-ipc/agentSwitchDepsCore.js';
import { createColdPiRehydrationBinding } from '../../maker-ipc/coldPiRehydrationBinding.js';
import { replayContextRecoveryWithPorts, type ReplayContextRecoveryPorts } from '../../maker-ipc/contextRecoveryAssembly.js';
import { directoryGrantsForRuntime, libraryExtraDirSlot } from '../../maker-ipc/extraDirsValidator.js';
import type { MakerSessionCreateOpts } from '../../maker-ipc/sessionRequest.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { readSessionExtraDirsFromDb } from '../session-storage.js';

type Boundary = 'logout' | 'account switch' | 'same-account generation';
const SESSION = 'library-owner-task';
const OWNER = 'owner-a';

let root: string;
let profile: string;
let userDir: string;
let revokedLibrary: string;
let activeLibrary: string;
let generation: number;
const opened: Database.Database[] = [];

function ownerDatabase(): { sqlite: Database.Database; client: DbClient } {
  const sqlite = new Database(':memory:');
  opened.push(sqlite);
  sqlite.exec(`CREATE TABLE "${getTableName(sessions)}" (${Object.values(getTableColumns(sessions))
    .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  return { sqlite, client: { drizzle: drizzle(sqlite) } as unknown as DbClient };
}

function seedSession(sqlite: Database.Database, extraDirs: string[]) {
  sqlite.prepare(`INSERT INTO sessions (id, title, agent_kind, model, working_dir, sdk_session_id, status, extra_dirs)
    VALUES (?, 'Owner fixture', 'pi', 'fixture-model', ?, 'native-pi', 'active', ?)`)
    .run(SESSION, root, JSON.stringify(extraDirs));
}

function recordRevokedLibrary() {
  const ownerBase = ownerScopedPath(realpathSync.native(profile), OWNER);
  mkdirSync(ownerBase, { recursive: true });
  writeFileSync(libraryGrantRevocationsPath(ownerBase), JSON.stringify({ version: 1, entries: [{
    id: 'revoked-entry', ghostId: '_ns__local__alpha', ownerId: OWNER, root: revokedLibrary, recordedAt: 1,
    expectedBefore: { bindingGeneration: null, bindingRealPath: null, rootPhysicalId: null }, committed: true,
  }] }), { mode: 0o600 });
}

function boundaryAction(boundary: Boundary | null, sqlite: Database.Database) {
  let fired = false;
  return () => {
    if (!boundary || fired) return;
    fired = true;
    generation += 1;
    if (boundary === 'logout') clearCurrentDbClient();
    else if (boundary === 'account switch') setCurrentDbClient(ownerDatabase().client, 'owner-b');
    else setCurrentDbClient({ drizzle: drizzle(sqlite) } as unknown as DbClient, OWNER);
  };
}

function straddlingRead(during: () => void, outcomes: unknown[]) {
  return (sessionId: string) => {
    const read = readSessionExtraDirsFromDb(sessionId);
    during();
    read.then(dirs => outcomes.push(dirs), (error: Error) => outcomes.push(error.message));
    return read;
  };
}

function grantedRoots(opts: Partial<MakerSessionCreateOpts> & { [LIBRARY_READ_ROOT]?: unknown }) {
  return [...(opts.extraDirs ?? []), ...(typeof opts[LIBRARY_READ_ROOT] === 'string' ? [opts[LIBRARY_READ_ROOT]] : [])];
}

async function coldPiRehydration(read: (id: string) => Promise<string[]>) {
  const started: MakerSessionCreateOpts[] = [];
  const rehydrate = createColdPiRehydrationBinding({
    maker: { getSession: () => undefined } as never,
    buildCreateOptsWithStderr: opts => ({ ...opts }),
    checkWorkDirExists: async () => true,
    synthesizeOrcaVendorOptionsFromDb: async () => undefined,
    readSessionExtraDirsFromDb: read,
    bootstrapSession: async opts => { started.push(opts); },
  });
  const outcome = await rehydrate(SESSION).then(() => 'started', (error: Error) => error.message);
  return { outcome, started };
}

async function contextRecoveryReplay(read: (id: string) => Promise<string[]>) {
  const started: MakerSessionCreateOpts[] = [];
  const ports = {
    getDbClient, sessions, eq,
    buildCreateOptsWithStderr: (opts: MakerSessionCreateOpts) => ({ ...opts }),
    dbToMakerAgentKind: () => 'pi',
    readSessionExtraDirsFromDb: read,
    directoryGrantsForRuntime,
    log: { warn() {} },
    readSessionWritableDirsFromDb: async () => [],
    sendToAgentAcceptedUnlocked: async (_id: string, _wire: unknown, opts: MakerSessionCreateOpts) => {
      started.push(opts);
      return { accepted: true };
    },
    persistedUserContentToWireMessage: (content: unknown) => content,
    withCindyMakeProjectUse: (_home: string, _dir: string, run: () => Promise<unknown>) => run(),
    app: { getPath: () => profile },
  };
  const outcome = await replayContextRecoveryWithPorts(ports as unknown as ReplayContextRecoveryPorts, SESSION, 'retained request', undefined, undefined)
    .then(result => (result.accepted ? 'started' : 'declined'), (error: Error) => error.message);
  return { outcome, started };
}

async function switchedEngineBootstrap(read: (id: string) => Promise<string[]>) {
  const started: MakerSessionCreateOpts[] = [];
  const bootstrap = createSwitchedSessionBootstrap({
    getActiveAppSession: () => ({ generation }) as never,
    buildCreateOptsWithStderr: (opts: MakerSessionCreateOpts) => ({ ...opts }),
    resolveSwitchedSessionVendorOptions: () => undefined,
    synthesizeOrcaVendorOptionsFromDb: async () => undefined,
    readSessionExtraDirsFromDb: read,
    directoryGrantsForRuntime,
    readSessionWritableDirsFromDb: async () => [],
    prepareWorkingDirForStart: async () => true,
    ensureRemoteReadyForSessionStart: async () => undefined,
    bootstrapSession: async (opts: MakerSessionCreateOpts) => { started.push(opts); return undefined as never; },
    broadcastSessionCreated: () => undefined,
    log: { warn() {} },
  } as never);
  const outcome = await bootstrap(SESSION).then(() => 'started', (error: Error) => error.message);
  return { outcome, started };
}

const ENTRIES = {
  'cold Pi rehydration': coldPiRehydration,
  'context recovery replay': contextRecoveryReplay,
  'agent switch executor': switchedEngineBootstrap,
} as const;

describe('desktop runtime starts that read persisted directories across an account boundary', () => {
  let ownerA: ReturnType<typeof ownerDatabase>;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'cindy-desktop-library-owner-'));
    profile = path.join(root, 'profile');
    userDir = path.join(root, 'user-read');
    revokedLibrary = path.join(root, 'revoked-library');
    activeLibrary = path.join(root, 'active-library');
    for (const dir of [profile, userDir, revokedLibrary, activeLibrary]) mkdirSync(dir, { recursive: true });
    configureUserDataDir(profile);
    generation = 1;
    ownerA = ownerDatabase();
    setCurrentDbClient(ownerA.client, OWNER);
    recordRevokedLibrary();
  });

  afterEach(() => {
    clearCurrentDbClient();
    for (const sqlite of opened.splice(0)) sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });

  for (const [entry, start] of Object.entries(ENTRIES)) {
    it(`${entry}: a stable owner keeps user folders and the active library and withholds the revoked one`, async () => {
      seedSession(ownerA.sqlite, [userDir, libraryExtraDirSlot(activeLibrary), libraryExtraDirSlot(revokedLibrary)]);
      const { outcome, started } = await start(readSessionExtraDirsFromDb);
      expect(outcome).toBe('started');
      expect(started).toHaveLength(1);
      expect(grantedRoots(started[0]!)).toEqual(expect.arrayContaining([userDir, activeLibrary]));
      expect(grantedRoots(started[0]!)).not.toContain(revokedLibrary);
    });

    for (const boundary of ['logout', 'account switch', 'same-account generation'] as const) {
      it(`${entry}: a directory read in flight across a ${boundary} is refused and never hands the revoked library to a runtime`, async () => {
        seedSession(ownerA.sqlite, [userDir, libraryExtraDirSlot(revokedLibrary)]);
        const outcomes: unknown[] = [];
        const { started } = await start(straddlingRead(boundaryAction(boundary, ownerA.sqlite), outcomes));
        expect(outcomes).toEqual(['session directories owner changed']);
        for (const opts of started) expect(grantedRoots(opts)).not.toContain(revokedLibrary);
      });
    }
  }
});
