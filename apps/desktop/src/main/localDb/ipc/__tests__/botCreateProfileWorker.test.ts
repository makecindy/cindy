import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ipcMain } from 'electron';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  BOT_TEMPLATE_PRESET_IDENTITIES, CINDY_DEFAULT_IDENTITY, PREVIOUS_CINDY_DEFAULT_IDENTITY,
} from '../../../../shared/botTemplatePreset.js';
import { queueBotInvitation } from '../../../maker-ipc/botInvitation.js';
import { createBotProjectNamer } from '../../../maker-ipc/botProjectMode.js';
import { prepareBotProjectWorkspace } from '../../../maker-ipc/botProjectMode.desktop.js';
import { coordinateBotModelSelection } from '../../../maker-ipc/botModelSelectionCoordinator.js';
import { buildDbWorkerBundle } from '../../__tests__/dbWorkerTestUtils.js';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../../client/current.js';
import { createDbClient, type DbClient } from '../../client/DbClient.js';
import { createLifecycleDbClientManager } from '../../client/lifecycleDbClient.js';
import type { DbTxName } from '../../client/tx/types.js';
import { isDbFreeOfUserData } from '../../guestAdoptionSnapshot.js';
import { runMigrationReplay } from '../../migrationRunner.js';
import { ensureCjkFtsTempTriggersInstalled } from '../../registerCjkSeg.js';
import { updateBotProfile } from '../bots.js';
import { listProjectAliases, upsertProjectAlias } from '../projectAliases.js';

const owner = vi.hoisted(() => ({ root: '', generation: 0 }));

vi.mock('../../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => String(owner.generation),
  ownerScopedUserDataPath: (...parts: string[]) => [owner.root, ...parts].join('/'),
  isAppSessionBoundaryPending: () => false,
  getDataOwnerLifetime: () => owner.generation,
  getActiveAppSession: () => ({ mode: 'local', dataOwnerId: 'test-owner', generation: owner.generation }),
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'test-owner', ownerGeneration: owner.generation }),
  onAppSessionCommitted: () => () => {},
  onAppSessionInvalidated: () => () => {},
  onAppSessionStable: () => () => {},
}));
vi.mock('../../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../../authManager.js', () => ({
  getAuthState: () => ({ user: null }),
  isPassiveSharedUserDataInstance: () => false,
}));
vi.mock('../../../maker-host/index.js', () => ({
  getMakerIfReady: () => null,
  validateBotCapabilityAdditions: async () => {},
}));
vi.mock('../../../maker-host/bot-model-chain-settings-store.js', () => ({
  readEffectiveBotModelChain: async () => [],
  readEffectiveBotPrimaryRoute: async () => null,
}));
vi.mock('../../../maker-ipc/appDefaultModelControl.js', () => ({
  resolveTeammateModelSelections: async () => [],
  validateTaskModel: async () => false,
}));
vi.mock('../../../maker-ipc/botInvitation.js', () => ({
  queueBotInvitation: vi.fn(),
}));
vi.mock('../../../maker-ipc/botCreationDraft.js', () => ({
  readBotCreationDraft: vi.fn(),
  generateBotCreationDraft: vi.fn(),
  generateBotCreationAvatar: vi.fn(),
}));
vi.mock('../../../maker-ipc/botLinkedProjects.js', () => ({ botLinkedProjectAccess: vi.fn() }));
vi.mock('../../../maker-ipc/botProjectMode.desktop.js', () => ({
  nameBotProject: vi.fn(),
  prepareBotProjectWorkspace: vi.fn(),
}));
vi.mock('../../../scheduler-host/ownTeammateProject.js', () => ({ ownTeammateProjectState: vi.fn() }));
vi.mock('../../../maker-ipc/botModelSelectionCoordinator.js', () => ({ coordinateBotModelSelection: vi.fn() }));
vi.mock('../../../companion-cloud/remoteSessionProjection.js', () => ({
  watchCompanionRemoteSessionProjection: vi.fn(),
}));
vi.mock('../../../maker-ipc/botReadStateStore.js', () => ({
  loadBotReadState: () => ({}),
  loadAcknowledgedBotReadState: () => ({}),
  readBotReadPosition: () => null,
}));
vi.mock('../../../maker-ipc/botReadStateIpc.js', () => ({ registerBotReadStateIpc: vi.fn() }));
vi.mock('../../../maker-ipc/botRemoteResourceInvalidation.js', () => ({ broadcastBotRemoteResourceChanged: vi.fn() }));
vi.mock('../../agentIslandSessionPatch.js', () => ({ notifyAgentIslandCompanionChanged: vi.fn() }));
vi.mock('../messages.js', () => ({
  createMessage() { throw new Error('Test must stop before writing a welcome message'); },
}));
vi.mock('../../index.js', () => ({
  ensureReady() { throw new Error('Test requires a real database Worker'); },
  getRawDb() { throw new Error('Test must use the temporary Worker database'); },
  getDrizzle() { throw new Error('Test must use the temporary Worker database'); },
}));

const desktop = path.resolve(import.meta.dirname, '../../../../..');
const drizzleDir = path.join(desktop, 'drizzle');
const vecLibrary = { darwin: 'vec0.dylib', linux: 'vec0.so', win32: 'vec0.dll' }[process.platform as 'darwin' | 'linux' | 'win32'];
const sqliteVecExtPath = path.join(desktop, 'native', 'sqlite-vec', `${process.platform}-${process.arch}`, vecLibrary);
const betterSqliteModulePath = createRequire(import.meta.url).resolve('better-sqlite3');
const now = 1_700_000_000_000;
const cindyTemplate = { capabilitiesJson: '{"templateId":"cindy"}' };
const duplicate = { code: 'ALREADY_EXISTS', message: 'A matching companion already exists' };
const empty = { profiles: 0, versions: 0, events: 0, avatars: 0, sessions: 0, links: 0 };

let root: string;
let snapshot: string;
let fileEntry: string;
let listBots: (event: unknown, args: unknown) => Promise<{ id: string }[]>;

beforeAll(async () => {
  vi.stubGlobal('fetch', () => { throw new Error('Companion fixture cannot use the network'); });
  root = mkdtempSync(path.join(os.tmpdir(), 'cindy-bot-create-worker-'));
  snapshot = path.join(root, 'migrated.sqlite');
  const db = new Database(snapshot);
  try {
    db.pragma('foreign_keys = ON');
    db.loadExtension(sqliteVecExtPath);
    ensureCjkFtsTempTriggersInstalled(db);
    runMigrationReplay(db, { drizzleDir });
  } finally {
    db.close();
  }
  fileEntry = await buildDbWorkerBundle(path.join(root, 'worker'));
  const ipc = vi.spyOn(ipcMain, 'handle');
  try {
    const { registerBotIpc } = await import('../bots.js');
    registerBotIpc();
    const list = ipc.mock.calls.find(([channel]) => channel === 'local-db:bots:list');
    if (!list) throw new Error('Companion list IPC handler was not registered');
    listBots = list[1] as typeof listBots;
  } finally {
    ipc.mockRestore();
  }
}, 60_000);

afterAll(() => {
  vi.unstubAllGlobals();
  if (root) rmSync(root, { recursive: true, force: true });
});

function ownerFixture(name: string): string {
  const directory = path.join(root, name);
  mkdirSync(directory);
  copyFileSync(snapshot, path.join(directory, 'data.sqlite'));
  return directory;
}

async function withWorker<T>(mode: 'file' | 'inline', directory: string, run: (client: DbClient) => Promise<T>): Promise<T> {
  owner.root = directory;
  owner.generation += 1;
  vi.stubEnv('XDT_DB_WORKER_INLINE', mode === 'inline' ? 'true' : undefined);
  vi.stubEnv('XDT_DB_INPROC', undefined);
  const manager = createLifecycleDbClientManager({
    getCurrentDbPath: () => path.join(directory, 'data.sqlite'),
    closeMainDb() { throw new Error('Test must use the temporary Worker database'); },
    quarantineMainDb(_userId, error) { throw error; },
    createWorkerClient: createDbClient,
    async createInprocClient() { throw new Error('Test requires a real database Worker'); },
    setCurrentDbClient,
    clearCurrentDbClient,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  try {
    expect(await manager.ensure('test-owner', {
      drizzleDir, sqliteVecExtPath, betterSqliteModulePath,
      ...(mode === 'file' ? { workerScriptPath: fileEntry } : {}),
    })).toEqual({ mode: 'worker', shouldReleaseMainDb: true });
    return await run(getDbClient());
  } finally {
    try {
      await manager.dispose('companion fixture finished');
    } finally {
      vi.unstubAllEnvs();
    }
  }
}

function profileCounts(client: DbClient) {
  return client.queryOne(`SELECT
    (SELECT COUNT(*) FROM bot_profiles) AS profiles,
    (SELECT COUNT(*) FROM bot_profile_versions) AS versions,
    (SELECT COUNT(*) FROM bot_lifecycle_events) AS events,
    (SELECT COUNT(*) FROM media_refs WHERE ref_kind = 'bot-avatar') AS avatars,
    (SELECT COUNT(*) FROM sessions) AS sessions,
    (SELECT COUNT(*) FROM bot_session_links) AS links`);
}

function profileArgs(id: string, displayName: string, fields: Record<string, unknown> = {}) {
  return {
    id, displayName, description: '', avatar: '🤖', avatarColor: 'violet', identitySource: '',
    capabilitiesJson: '{}', now, ...fields,
  };
}

function createProfile(client: DbClient, id: string, displayName: string, fields?: Record<string, unknown>) {
  return client.tx('bots.createProfile', profileArgs(id, displayName, fields));
}

describe.each(['file', 'inline'] as const)('%s database Worker', (mode) => {
  it('creates one initial companion through the list IPC and reuses it across lists and restart', async () => {
    const directory = ownerFixture(`${mode}-list`);
    const receipt = path.join(directory, 'bots', '.initial-companion');
    const initialState = { ...empty, profiles: 1, versions: 1, events: 1 };
    const readLists = (requests: number) => withWorker(mode, directory, async client => {
      const tx = vi.spyOn(client, 'tx');
      const lists = [];
      for (let index = 0; index < requests; index++) {
        const profiles = await listBots({}, { locale: 'en-US' });
        lists.push({
          ids: profiles.map(({ id }) => id),
          counts: await profileCounts(client),
          receipt: existsSync(receipt),
        });
      }
      const creates = await Promise.all(tx.mock.calls.flatMap(([name], index) => {
        if (name !== 'bots.createProfile') return [];
        return [Promise.resolve(tx.mock.results[index]!.value).then(
          () => 'created',
          (error: Error & { code?: string }) => `${error.code}: ${error.message}`,
        )];
      }));
      return { lists, creates };
    });
    const first = await readLists(2);
    const restarted = await readLists(1);
    const listed = { ids: ['cindy-default'], counts: initialState, receipt: true };
    expect({ first, restarted }).toEqual({
      first: { lists: [listed, listed], creates: ['created'] },
      restarted: { lists: [listed], creates: [] },
    });
  }, 15_000);

  it('keeps profile creation atomic and enforces name, Cindy and inactive copy rules', async () => {
    await withWorker(mode, ownerFixture(`${mode}-profile`), async client => {
      const create = (id: string, name: string, fields?: Record<string, unknown>) => createProfile(client, id, name, fields);
      const status = (id: string, value: 'archived' | 'deleting') => client.exec('UPDATE bot_profiles SET status = ? WHERE id = ?', [value, id]);
      await expect(create('original', 'Renamed', cindyTemplate)).resolves.toBeUndefined();
      const readOriginal = () => client.queryOne(`SELECT p.current_version, p.status, p.canonical_session_id,
        v.version, e.event_type, e.session_id
        FROM bot_profiles p JOIN bot_profile_versions v ON v.bot_id = p.id
        JOIN bot_lifecycle_events e ON e.bot_id = p.id WHERE p.id = 'original'`);
      const original = {
        current_version: 1, status: 'active', canonical_session_id: null,
        version: 1, event_type: 'created', session_id: null,
      };
      await expect(readOriginal()).resolves.toEqual(original);
      await expect(create('name-conflict', '　ｒＥＮＡＭＥＤ　')).rejects.toMatchObject(duplicate);
      await expect(create('cindy-conflict', 'Different', cindyTemplate)).rejects.toMatchObject(duplicate);
      await expect(create('same-name-inactive', 'Renamed', { ...cindyTemplate, inactiveCindyIds: ['original'] }))
        .rejects.toMatchObject(duplicate);
      await expect(create('invalid-array', 'Invalid input', { inactiveCindyIds: true }))
        .rejects.toMatchObject({ code: 'INVALID_ARGS', message: 'inactiveCindyIds must be a string array' });
      await expect(create('invalid-item', 'Invalid input', { inactiveCindyIds: [123] }))
        .rejects.toMatchObject({ code: 'INVALID_ARGS', message: 'inactiveCindyIds item must be a string' });
      await expect(create('invalid-flag', 'Invalid input', { allowDuplicateName: 'true' }))
        .rejects.toMatchObject({ code: 'INVALID_ARGS', message: 'allowDuplicateName must be a boolean' });
      await expect(profileCounts(client)).resolves.toEqual({ ...empty, profiles: 1, versions: 1, events: 1 });

      await create('incoming', 'Cloud Cindy', { ...cindyTemplate, inactiveCindyIds: ['original'] });
      await expect(readOriginal()).resolves.toEqual(original);
      await expect(create('still-active', 'Third', { ...cindyTemplate, inactiveCindyIds: ['original'] }))
        .rejects.toMatchObject(duplicate);
      await status('incoming', 'archived');
      await status('original', 'deleting');
      await expect(create('deleting-blocks', 'Third', { ...cindyTemplate, inactiveCindyIds: ['original'] }))
        .rejects.toMatchObject(duplicate);
      await status('original', 'archived');
      await create('third', 'Cloud Cindy', cindyTemplate);
      await create('name-bypass', 'Cloud Cindy', { allowDuplicateName: true });
      await expect(create('cindy-bypass', 'Cloud Cindy', { ...cindyTemplate, allowDuplicateName: true }))
        .rejects.toMatchObject(duplicate);
      await status('third', 'archived');
      await create('identity-only', 'Identity Cindy', { identitySource: CINDY_DEFAULT_IDENTITY });
      await expect(create('identity-conflict', 'Fourth', cindyTemplate)).rejects.toMatchObject(duplicate);
    });
  });

  it('rolls back when an avatar foreign key fails and allows a retry with a valid blob', async () => {
    await withWorker(mode, ownerFixture(`${mode}-avatar`), async client => {
      const hash = 'a'.repeat(64);
      const create = () => createProfile(client, 'avatar', 'Avatar', {
        avatar: `cindy-media://blobs/${hash}.png`, botAvatarRef: { id: 'ref', hash, createdAt: now },
      });
      await expect(create()).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' });
      await expect(profileCounts(client)).resolves.toEqual(empty);
      await client.exec(
        'INSERT INTO media_blobs (hash, ext, mime_type, bytes, created_at, last_access_at) VALUES (?, ?, ?, ?, ?, ?)',
        [hash, 'png', 'image/png', 8, now, now],
      );
      await expect(create()).resolves.toBeUndefined();
      await expect(client.queryOne('SELECT hash, ref_id, ref_kind, origin_kind FROM media_refs WHERE id = ?', ['ref']))
        .resolves.toEqual({ hash, ref_id: 'avatar', ref_kind: 'bot-avatar', origin_kind: 'user' });
      await expect(profileCounts(client)).resolves.toEqual({ ...empty, profiles: 1, versions: 1, events: 1, avatars: 1 });
    });
  });

  it('rejects an unknown transaction', async () => {
    await withWorker(mode, ownerFixture(`${mode}-unknown`), async client => {
      await expect(client.tx('fixture.unknown' as DbTxName, {})).rejects.toMatchObject({
        code: 'UNKNOWN_TX', message: 'unknown tx: fixture.unknown',
      });
    });
  });
});

it('recognizes current, previous and template identities in a real inline Worker from minified transport code', async () => {
  const directory = ownerFixture('minified-inline');
  const outDir = path.join(root, 'minified');
  await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      outDir,
      copyPublicDir: false,
      target: 'node22',
      minify: 'esbuild',
      rollupOptions: {
        external: isBuiltin,
        input: path.join(desktop, 'src/main/localDb/client/WorkerThreadTransport.ts'),
        preserveEntrySignatures: 'strict',
        output: { format: 'cjs', entryFileNames: 'transport.cjs', inlineDynamicImports: true },
      },
    },
  });
  const { WorkerThreadTransport } = createRequire(import.meta.url)(path.join(outDir, 'transport.cjs')) as
    typeof import('../../client/WorkerThreadTransport.js');
  const transport = new WorkerThreadTransport({
    userId: 'test-owner',
    dbPath: path.join(directory, 'data.sqlite'),
    drizzleDir,
    sqliteVecExtPath,
    betterSqliteModulePath,
    useInlineWorker: true,
  });
  const create = (id: string, name: string, fields?: Record<string, unknown>) =>
    transport.send('tx', { name: 'bots.createProfile', args: profileArgs(id, name, fields) });
  try {
    await expect(create('custom', 'Custom companion', { identitySource: 'Custom identity' })).resolves.toBeUndefined();
    await expect(create('cindy', 'Cindy', cindyTemplate)).resolves.toBeUndefined();
    await transport.send('run', { sql: "UPDATE bot_profiles SET status = 'archived' WHERE id = 'cindy'" });
    const identities = [CINDY_DEFAULT_IDENTITY, PREVIOUS_CINDY_DEFAULT_IDENTITY, BOT_TEMPLATE_PRESET_IDENTITIES.cindy];
    for (const [index, identitySource] of identities.entries()) {
      const id = `identity-${index}`;
      await expect(create(id, `Identity ${index}`, { identitySource })).resolves.toBeUndefined();
      await expect(create('conflict', 'Different name', cindyTemplate)).rejects.toMatchObject(duplicate);
      await transport.send('run', { sql: "UPDATE bot_profiles SET status = 'archived' WHERE id = ?", params: [id] });
    }
  } finally {
    await transport.close();
  }
}, 30_000);

describe('whole database replacement after the app set up its default companion', () => {
  it('stays replaceable until the user changes the companion', async () => {
    const directory = ownerFixture('replaceable-default');
    const file = path.join(directory, 'data.sqlite');
    const real = await vi.importActual<typeof import('../../../maker-ipc/botInvitation.js')>(
      '../../../maker-ipc/botInvitation.js',
    );
    vi.mocked(queueBotInvitation).mockImplementation(real.queueBotInvitation);
    real.setBotInvitationRuntimeReady({ discardLegacyQueuedWelcome: async () => true });
    vi.mocked(prepareBotProjectWorkspace).mockResolvedValue(null as never);
    vi.mocked(coordinateBotModelSelection).mockImplementation(async (_sessionIds, commit) => { await commit(); });
    try {
      await withWorker('file', directory, async client => {
        await listBots({}, { locale: 'en-US' });
        await vi.waitFor(async () => {
          expect(await client.queryOne(`SELECT json_extract(v.capabilities_json, '$.invitation.stage') AS stage
            FROM bot_profiles p JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version`))
            .toEqual({ stage: 'welcome' });
        }, { timeout: 30_000 });
        await updateBotProfile({ id: 'cindy-default', capabilities: { projectMode: true } });
        const workspace = path.join(directory, 'bots', 'cindy-default', 'workspace');
        await createBotProjectNamer({ list: listProjectAliases, upsert: upsertProjectAlias })(
          'cindy-default', workspace, 'Cindy',
        );
        expect(await client.queryOne(`SELECT current_version AS version,
          (SELECT COUNT(*) FROM project_aliases) AS aliases FROM bot_profiles`))
          .toEqual({ version: 4, aliases: 1 });
      });
    } finally {
      vi.mocked(queueBotInvitation).mockReset();
    }
    const optimize = new Database(file);
    try {
      optimize.loadExtension(sqliteVecExtPath);
      optimize.exec('ANALYZE');
    } finally {
      optimize.close();
    }
    expect(isDbFreeOfUserData(file)).toBe(true);
    await withWorker('file', directory, () => updateBotProfile({ id: 'cindy-default', capabilities: { permissions: 'ask' } }));
    expect(isDbFreeOfUserData(file)).toBe(false);
  }, 90_000);
});
