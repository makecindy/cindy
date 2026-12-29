import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { configureOwnerContext } from '../../ownerContext.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { legacyCodexAccountHome } from '../codex-account-path.js';
import { CodexThreadLocations } from '../codex-thread-locations.js';
import * as desktop from '../codex-thread-storage.js';
import * as sessionState from '../../appSessionState.js';
import * as localSessions from '../codex-local-sessions.js';
import { getDesktopCodexHome } from '../codex-local-sessions.js';
import { createHostCodexThreadStorage } from '../../../../../host/src/agent/codex-thread-storage.js';
import { createHostCodexAccounts } from '../../../../../host/src/agent/provider-config.js';

const h = vi.hoisted(() => ({
  profile: '',
  owner: 'storage-owner' as string | null,
  generation: 1,
}));
vi.mock('electron', () => ({ app: { getPath: () => h.profile } }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {} }) }));
vi.mock('../codex-account-auth.desktop.js', () => ({
  codexAccountHome: (id: string) => legacyCodexAccountHome(h.profile, h.owner, id),
}));
vi.mock('../../appSessionState.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../appSessionState.js')>()),
  getActiveAppSession: () => ({
    mode: h.owner ? 'cloud' : 'signed-out',
    dataOwnerId: h.owner,
    generation: h.generation,
  }),
  activeOwnerScopeKey: () => `${h.owner ?? 'none'}:${h.generation}`,
  isAppSessionBoundaryPending: () => false,
}));
const id = '019dcd5a-6e54-7960-95e0-aa68117a28d1';
let root = '';
function index() {
  return new CodexThreadLocations(
    path.join(legacyCodexAccountHome(h.profile, h.owner, 'thread-index'), 'locations'),
  );
}
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((entry) => {
        const file = path.join(dir, entry.name);
        return entry.isDirectory()
          ? [
              [entry.name, 'directory'],
              ...Object.entries(snapshot(file)).map(([key, value]) => [
                path.join(entry.name, key),
                value,
              ]),
            ]
          : [[entry.name, fs.readFileSync(file).toString('base64')]];
      }),
  );
}
function rollout(home: string) {
  const file = path.join(home, 'sessions', `rollout-2026-11-14T00-00-00-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-11-14T00:00:00Z',
      payload: {
        id,
        timestamp: '2026-11-14T00:00:00Z',
        cwd: root,
        originator: 'codex_cli_rs',
        source: 'cli',
        model_provider: 'openai',
      },
    }) + '\n',
  );
  return file;
}
function state(home: string, file: string, threadId = id) {
  const db = new Database(path.join(home, 'state_1.sqlite'));
  db.exec(
    'CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, source TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL, approval_mode TEXT NOT NULL, tokens_used INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, archived_at INTEGER, model TEXT, reasoning_effort TEXT, thread_source TEXT, originator TEXT)',
  );
  db.prepare(
    "INSERT INTO threads (id,rollout_path,created_at,updated_at,source,cwd,title,approval_mode) VALUES (?,?,1,1,'cli',?,'Fixture','on-request')",
  ).run(threadId, file, root);
  db.close();
}
function host() {
  let closed = false;
  const owner = `${h.owner ?? 'none'}:${h.generation}`;
  const check = () => {
    if (closed || owner !== `${h.owner ?? 'none'}:${h.generation}`)
      throw Error('CODEX_RUNTIME_OWNER_CHANGED');
  };
  const accounts = createHostCodexAccounts(
    { profileDir: h.profile },
    { owner, check, closed: () => closed },
  );
  const binding = createHostCodexThreadStorage({ profileDir: h.profile, accounts, check });
  return {
    ...binding.deps,
    readCodexThreadStorageReadOnly: binding.readCodexThreadStorageReadOnly,
    close: () => {
      closed = true;
    },
  };
}
beforeEach(() => {
  root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-storage-parity-')),
  );
  h.profile = path.join(root, 'profiles', 'CindyGlobal');
  h.owner = 'storage-owner';
  h.generation = 1;
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(h.profile, { recursive: true });
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  for (const [key, value] of Object.entries({
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(root, 'external'),
    APPDATA: path.join(root, 'appdata'),
    LOCALAPPDATA: path.join(root, 'localappdata'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
  }))
    vi.stubEnv(key, value);
  configureOwnerContext({
    read: () => ({ dataOwnerId: h.owner, generation: h.generation, boundaryPending: false }),
    fallbackBaseDir: () => h.profile,
  });
});
afterEach(() => {
  clearCurrentDbClient();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each(['desktop', 'host'] as const)('canonical history through %s', (launcher) => {
  const binding = () => (launcher === 'desktop' ? desktop : host());
  it.each(['indexed', 'indexed-legacy', 'current', 'external', 'ownerless'] as const)(
    'locates %s history with zero writes and no scan outside the fixture',
    async (source) => {
      const home =
        source === 'external' ? process.env.CODEX_HOME! : path.join(h.profile, 'codex-home');
      const file = rollout(home);
      if (source === 'indexed') await index().record(id, file, path.join(root, 'separate-sqlite'));
      if (source === 'indexed-legacy') await index().record(id, file);
      if (source === 'ownerless') h.owner = null;
      const before = snapshot(root);
      const reads: string[] = [];
      const native = fs.realpathSync.native;
      const realpath = fs.realpathSync;
      const readdir = fsp.readdir;
      vi.spyOn(fs, 'realpathSync').mockImplementation(((...args: Parameters<typeof realpath>) => {
        reads.push(String(args[0]));
        return Reflect.apply(realpath, fs, args);
      }) as typeof realpath);
      Object.assign(fs.realpathSync, { native });
      vi.spyOn(fsp, 'readdir').mockImplementation(((...args: Parameters<typeof readdir>) => {
        reads.push(String(args[0]));
        return Reflect.apply(readdir, fsp, args);
      }) as typeof readdir);
      expect(await binding().readCodexThreadStorageReadOnly(id)).toEqual({
        historyHome: home,
        sqliteHome: source === 'indexed' ? path.join(root, 'separate-sqlite') : home,
        rolloutPath: file,
      });
      expect(snapshot(root)).toEqual(before);
      if (!source.startsWith('indexed')) expect(reads.length).toBeGreaterThan(0);
      for (const file of reads)
        expect(
          file === root || file.startsWith(root + path.sep),
          `outside fixture: ${file}; root=${root}`,
        ).toBe(true);
    },
  );
  it('prepares indexed history without changing its original SQLite home', async () => {
    const home = path.join(root, 'account-a');
    const file = rollout(home);
    const sqliteHome = path.join(root, 'original-state');
    await index().record(id, file, sqliteHome);
    const b = binding();
    expect(await b.resolveCodexThreadStorage(id)).toEqual({
      historyHome: home,
      sqliteHome,
      rolloutPath: file,
    });
    expect(await b.prepareCodexResumeSession(id)).toBe(file);
  });
  describe('indexed paginated ancestor recovery', () => {
    const parentId = '019dcd5a-6e54-7960-95e0-aa68117a28d2';
    const grandparentId = '019dcd5a-6e54-7960-95e0-aa68117a28d3';

    async function fixture(scenario: string, adoptedId = scenario === 'adopted-root' ? id : undefined) {
      const account = (name: string, owner = h.owner) => legacyCodexAccountHome(h.profile, owner, name);
      const target = account('child-account');
      const parentHome = account('parent-account', scenario === 'other-owner' ? 'other-user' : h.owner);
      const grandparentHome = account('grandparent-account');
      const sourceHome = process.env.CODEX_HOME!;
      const filename = (threadId: string) => 'rollout-2026-11-14T00-00-00-' + threadId + '.jsonl';
      const write = (home: string, threadId: string, base?: { thread_id: string; end_byte_offset: number; end_ordinal_exclusive: number }) => {
        const name = threadId === adoptedId ? `rollout-cindy-adopted-${filename(threadId)}` : filename(threadId);
        const file = path.join(home, 'sessions', name);
        const line = JSON.stringify({ type: 'session_meta', ordinal: 0, payload: {
          id: threadId, history_mode: 'paginated', ...(base ? { history_base: base } : {}),
        } });
        const contents = line + '\n' + JSON.stringify({ ordinal: 1, type: 'response_item', payload: { text: 'synthetic history ' + threadId } }) + '\n';
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, contents);
        return { file, line, contents, ref: { thread_id: threadId, end_byte_offset: Buffer.byteLength(contents), end_ordinal_exclusive: 2 } };
      };
      const grandparent = write(grandparentHome, grandparentId);
      const parent = write(parentHome, parentId, grandparent.ref);
      const child = write(target, id, parent.ref);
      const sourceChild = path.join(sourceHome, 'sessions', filename(id));
      fs.mkdirSync(path.dirname(sourceChild), { recursive: true });
      fs.writeFileSync(sourceChild, child.contents);
      fs.writeFileSync(child.file + '.source.json', JSON.stringify({ sourceHome, rootLine: child.line }));
      state(target, child.file);
      state(parentHome, parent.file, parentId);
      state(grandparentHome, grandparent.file, grandparentId);
      await index().record(id, child.file, target);
      if (scenario !== 'missing-index') await index().record(parentId, parent.file, parentHome);
      await index().record(grandparentId, grandparent.file, grandparentHome);
      const localParent = path.join(target, 'sessions', filename(parentId));
      const localGrandparent = path.join(target, 'sessions', filename(grandparentId));
      return { target, parentHome, parent, child, grandparent, localParent, localGrandparent, sourceHome };
    }

    it('restores a complete indexed parent chain across history homes once and keeps its original pointers', async () => {
      const f = await fixture('valid');
      const b = binding();
      expect(await b.readCodexThreadStorageReadOnly(parentId)).toEqual({
        historyHome: f.parentHome, sqliteHome: f.parentHome, rolloutPath: f.parent.file,
      });
      expect(await b.prepareCodexResumeSession(id)).toBe(f.child.file);
      expect(fs.readFileSync(f.localParent, 'utf8')).toBe(f.parent.contents);
      expect(fs.readFileSync(f.localGrandparent, 'utf8')).toBe(f.grandparent.contents);
      const before = snapshot(root);
      expect(await b.prepareCodexResumeSession(id)).toBe(f.child.file);
      expect(snapshot(root)).toEqual(before);
      expect(await index().read(id)).toBe(f.child.file);
      expect(await index().read(parentId)).toBe(f.parent.file);
    });

    it.each(['parent', 'grandparent'] as const)(
      'restores a child after resolving the canonical indexed %s without registering it', async ancestor => {
        const ancestorId = ancestor === 'parent' ? parentId : grandparentId;
        const f = await fixture('valid', ancestorId);
        const original = f[ancestor].file;
        const home = path.dirname(path.dirname(original));
        const canonical = path.join(path.dirname(original), path.basename(original).replace('rollout-cindy-adopted-', ''));
        expect(await binding().resolveCodexThreadStorage(ancestorId)).toEqual({ historyHome: home, sqliteHome: home, rolloutPath: canonical });
        expect(await index().read(ancestorId)).toBe(original);
        expect(fs.statSync(canonical, { bigint: true }).ino).toBe(fs.statSync(original, { bigint: true }).ino);
        const dbPath = path.join(home, 'state_1.sqlite');
        const db = new Database(dbPath);
        try {
          expect(db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(ancestorId)).toEqual({ rollout_path: canonical });
        } finally { db.close(); }
        expect(await binding().prepareCodexResumeSession(id)).toBe(f.child.file);
        expect(fs.readFileSync(f.localParent, 'utf8')).toBe(f.parent.contents);
        expect(fs.readFileSync(f.localGrandparent, 'utf8')).toBe(f.grandparent.contents);
        expect(await index().read(ancestorId)).toBe(original);
        const after = snapshot(root);
        expect(await binding().prepareCodexResumeSession(id)).toBe(f.child.file);
        expect(snapshot(root)).toEqual(after);
      },
    );

    it.each(['replacement', 'unrelated pointer', 'outside pointer', 'replacement after publication', 'pointer after publication'] as const)(
      'rejects an invalid canonical indexed ancestor (%s)', async scenario => {
        const f = await fixture('valid', parentId);
        const canonical = path.join(path.dirname(f.parent.file), path.basename(f.parent.file).replace('rollout-cindy-adopted-', ''));
        expect((await binding().resolveCodexThreadStorage(parentId))?.rolloutPath).toBe(canonical);
        const dbPath = path.join(f.parentHome, 'state_1.sqlite');
        const unrelated = scenario === 'outside pointer' ? path.join(root, path.basename(canonical)) : canonical.replace('T00-00-00-', 'T00-00-01-');
        const replace = () => {
          fs.unlinkSync(canonical);
          fs.writeFileSync(canonical, f.parent.contents);
          expect(fs.statSync(canonical, { bigint: true }).ino).not.toBe(fs.statSync(f.parent.file, { bigint: true }).ino);
        };
        const changePointer = () => {
          fs.linkSync(f.parent.file, unrelated);
          const writer = new Database(dbPath);
          try { writer.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(unrelated, parentId); }
          finally { writer.close(); }
        };
        const afterPublication = scenario.endsWith('after publication');
        const link = fsp.link;
        const publish = vi.spyOn(fsp, 'link').mockImplementation(async (source, dest) => {
          await link(source, dest);
          if (afterPublication && dest === f.localParent) {
            if (scenario === 'replacement after publication') replace();
            else changePointer();
          }
        });
        if (!afterPublication) {
          if (scenario === 'replacement') replace();
          else changePointer();
        }
        try {
          await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
        } finally { publish.mockRestore(); }
        expect(fs.existsSync(f.localParent)).toBe(afterPublication);
        expect(await index().read(parentId)).toBe(f.parent.file);
        expect(fs.readFileSync(f.parent.file, 'utf8')).toBe(f.parent.contents);
        const before = snapshot(root);
        await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
        expect(snapshot(root)).toEqual(before);
      },
    );

    it('keeps using the local and verified source history when the ancestor has no index', async () => {
      const f = await fixture('missing-index');
      fs.copyFileSync(f.parent.file, f.localParent);
      const sourceAncestor = path.join(f.sourceHome, 'sessions', path.basename(f.grandparent.file));
      fs.copyFileSync(f.grandparent.file, sourceAncestor);
      expect(await binding().prepareCodexResumeSession(id)).toBe(f.child.file);
      expect(fs.readFileSync(f.localGrandparent, 'utf8')).toBe(f.grandparent.contents);
      expect(await index().read(parentId)).toBeUndefined();
    });

    it.each(['local', 'source'] as const)('does not bypass a truncated %s ancestor via the index', async home => {
      const f = await fixture('valid');
      const file = home === 'local' ? f.localParent : path.join(f.sourceHome, 'sessions', path.basename(f.parent.file));
      fs.writeFileSync(file, f.parent.contents.slice(0, -1));
      await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow('shorter than its referenced range');
      expect(fs.readFileSync(file, 'utf8')).toBe(f.parent.contents.slice(0, -1));
      expect(fs.existsSync(f.localGrandparent)).toBe(false);
    });

    it.each(['owner', 'index', 'state', 'snapshot'] as const)(
      'rejects an ancestor when its %s changes during publication', async changed => {
        const f = await fixture('valid');
        const copy = fsp.copyFile;
        vi.spyOn(fsp, 'copyFile').mockImplementation(async (source, dest, flags) => {
          await copy(source, dest, flags);
          if (changed === 'owner') h.generation++;
          if (changed === 'index') {
            const file = path.join(legacyCodexAccountHome(h.profile, h.owner, 'thread-index'), 'locations', parentId + '.json');
            fs.writeFileSync(file, JSON.stringify({ threadId: parentId, path: f.child.file, sqliteHome: f.target }));
          }
          if (changed === 'state') {
            const db = new Database(path.join(f.parentHome, 'state_1.sqlite'));
            try { db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(f.child.file, parentId); }
            finally { db.close(); }
          }
          if (changed === 'snapshot') fs.appendFileSync(f.parent.file, '\n');
        });
        await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
        expect(fs.existsSync(f.localParent)).toBe(false);
        expect(fs.existsSync(f.localGrandparent)).toBe(false);
      },
    );

    it.each(['state changed', 'interrupted after link', 'concurrent replacement'] as const)(
      'rejects retry of an indexed ancestor after publication (%s)', async scenario => {
        const f = await fixture('valid');
        const b = binding();
        const grandparentDb = path.join(path.dirname(path.dirname(f.grandparent.file)), 'state_1.sqlite');
        const changePointer = (file: string) => {
          const db = new Database(grandparentDb);
          try { db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(file, grandparentId); }
          finally { db.close(); }
        };
        const replacement = f.grandparent.contents.replace('synthetic', 'different');
        const link = fsp.link;
        const publish = vi.spyOn(fsp, 'link').mockImplementation(async (source, dest) => {
          await link(source, dest);
          if (dest !== f.localGrandparent) return;
          changePointer(f.child.file);
          if (scenario === 'concurrent replacement') {
            fs.unlinkSync(dest);
            fs.writeFileSync(dest, replacement);
          }
          if (scenario === 'interrupted after link') throw new Error('interrupted after ancestor publication');
        });
        await expect(b.prepareCodexResumeSession(id)).rejects.toThrow();
        publish.mockRestore();
        await expect(b.prepareCodexResumeSession(id)).rejects.toThrow();
        await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
        expect(fs.readFileSync(f.localGrandparent, 'utf8')).toBe(
          scenario === 'concurrent replacement' ? replacement : f.grandparent.contents,
        );
        expect(fs.readFileSync(f.grandparent.file, 'utf8')).toBe(f.grandparent.contents);
        changePointer(f.grandparent.file);
        if (scenario === 'concurrent replacement') {
          await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
          expect(fs.readFileSync(f.localGrandparent, 'utf8')).toBe(replacement);
          return;
        }
        expect(await binding().prepareCodexResumeSession(id)).toBe(f.child.file);
        const before = snapshot(root);
        expect(await binding().prepareCodexResumeSession(id)).toBe(f.child.file);
        expect(snapshot(root)).toEqual(before);
      },
    );

    it.each(['target', 'source', 'indexed'] as const)(
      'rejects a new conflicting indexed ancestor copy before returning (%s)', async home => {
        const f = await fixture('valid');
        const directory = home === 'target' ? path.dirname(f.localParent)
          : home === 'source' ? path.join(f.sourceHome, 'sessions') : path.dirname(f.parent.file);
        const conflict = path.join(directory, path.basename(f.parent.file).replace('T00-00-00-', 'T00-00-01-'));
        const contents = f.parent.contents.replace('synthetic', 'different');
        const link = fsp.link;
        const publish = vi.spyOn(fsp, 'link').mockImplementation(async (source, dest) => {
          await link(source, dest);
          if (dest === f.localParent) fs.writeFileSync(conflict, contents);
        });
        try {
          await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
        } finally { publish.mockRestore(); }
        expect(fs.readFileSync(conflict, 'utf8')).toBe(contents);
        expect(fs.readFileSync(f.localParent, 'utf8')).toBe(f.parent.contents);
        const pending = path.join(f.target, `.cindy-indexed-ancestor-${parentId}.pending`);
        expect(fs.statSync(pending).isDirectory()).toBe(true);
        await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
        fs.unlinkSync(conflict);
        expect(await binding().prepareCodexResumeSession(id)).toBe(f.child.file);
        expect(fs.existsSync(pending)).toBe(false);
      },
    );

    it.each(['canonical', 'replacement', 'unrelated pointer', 'outside pointer'] as const)(
      'revalidates a repaired root filename after an indexed ancestor conflict (%s)', async scenario => {
        const f = await fixture('adopted-root');
        const canonical = path.join(path.dirname(f.child.file), path.basename(f.child.file).replace('rollout-cindy-adopted-', ''));
        const conflict = f.localParent.replace('T00-00-00-', 'T00-00-01-');
        const contents = f.parent.contents.replace('synthetic', 'different');
        const link = fsp.link;
        const publish = vi.spyOn(fsp, 'link').mockImplementation(async (source, dest) => {
          await link(source, dest);
          if (dest === f.localParent) fs.writeFileSync(conflict, contents);
        });
        try {
          await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow('ambiguous paginated history ancestor');
        } finally { publish.mockRestore(); }
        const dbPath = path.join(f.target, 'state_1.sqlite');
        const pending = [parentId, grandparentId].map(ancestorId => path.join(f.target, `.cindy-indexed-ancestor-${ancestorId}.pending`));
        expect(pending.every(marker => fs.statSync(marker).isDirectory())).toBe(true);
        expect(fs.readFileSync(conflict, 'utf8')).toBe(contents);
        const originalStat = fs.statSync(f.child.file, { bigint: true });
        expect(fs.statSync(canonical, { bigint: true }).ino).toBe(originalStat.ino);
        const db = new Database(dbPath);
        try {
          expect(db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(id)).toEqual({ rollout_path: canonical });
        } finally { db.close(); }
        expect(await index().read(id)).toBe(f.child.file);
        fs.unlinkSync(conflict);
        if (scenario === 'replacement') {
          fs.unlinkSync(canonical);
          fs.writeFileSync(canonical, f.child.contents);
          expect(fs.statSync(canonical, { bigint: true }).ino).not.toBe(originalStat.ino);
        } else if (scenario !== 'canonical') {
          const unrelated = scenario === 'outside pointer' ? path.join(root, path.basename(canonical)) : canonical.replace('T00-00-00-', 'T00-00-01-');
          fs.linkSync(f.child.file, unrelated);
          const writer = new Database(dbPath);
          try { writer.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(unrelated, id); }
          finally { writer.close(); }
        }
        const before = snapshot(root);
        if (scenario !== 'canonical') {
          await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
          expect(snapshot(root)).toEqual(before);
          return;
        }
        expect(await binding().prepareCodexResumeSession(id)).toBe(canonical);
        expect(pending.every(marker => !fs.existsSync(marker))).toBe(true);
        expect(await index().read(id)).toBe(f.child.file);
        const recovered = snapshot(root);
        expect(await binding().prepareCodexResumeSession(id)).toBe(canonical);
        expect(snapshot(root)).toEqual(recovered);
      },
    );

    it('rejects a replaced canonical root during final indexed ancestor verification', async () => {
      const f = await fixture('adopted-root');
      const canonical = path.join(path.dirname(f.child.file), path.basename(f.child.file).replace('rollout-cindy-adopted-', ''));
      const read = fsp.readdir;
      let replaced = false;
      const scan = vi.spyOn(fsp, 'readdir').mockImplementation(async (...args) => {
        const entries = await read(...args);
        if (!replaced && fs.existsSync(canonical)) {
          fs.unlinkSync(canonical);
          fs.writeFileSync(canonical, f.child.contents);
          replaced = true;
        }
        return entries;
      });
      try {
        await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
      } finally { scan.mockRestore(); }
      expect(replaced).toBe(true);
      expect(fs.readFileSync(canonical, 'utf8')).toBe(f.child.contents);
      expect(fs.statSync(canonical, { bigint: true }).ino).not.toBe(fs.statSync(f.child.file, { bigint: true }).ino);
      expect(await index().read(id)).toBe(f.child.file);
      const pending = path.join(f.target, `.cindy-indexed-ancestor-${parentId}.pending`);
      expect(fs.statSync(pending).isDirectory()).toBe(true);
      await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
    });

    it('rejects a conflicting indexed ancestor copy created while staging the publication', async () => {
      const f = await fixture('valid');
      const conflict = f.localParent.replace('T00-00-00-', 'T00-00-01-');
      const contents = f.parent.contents.replace('synthetic', 'different');
      const copy = fsp.copyFile;
      const stage = vi.spyOn(fsp, 'copyFile').mockImplementation(async (source, dest, flags) => {
        await copy(source, dest, flags);
        if (source === f.parent.file) fs.writeFileSync(conflict, contents);
      });
      try {
        await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
      } finally { stage.mockRestore(); }
      expect(fs.existsSync(f.localParent)).toBe(false);
      expect(fs.readFileSync(conflict, 'utf8')).toBe(contents);
      fs.unlinkSync(conflict);
      expect(await binding().prepareCodexResumeSession(id)).toBe(f.child.file);
    });

    it.each(['append', 'truncate source', 'truncate local', 'replace prefix', 'truncate tail', 'replace tail'] as const)(
      'revalidates a pending indexed ancestor against its complete local prefix (%s)', async change => {
        const f = await fixture('valid');
        const tail = JSON.stringify({ ordinal: 2, type: 'response_item', payload: { text: 'unreferenced synthetic history' } }) + '\n';
        const original = f.parent.contents + tail;
        fs.appendFileSync(f.parent.file, tail);
        const appended = JSON.stringify({ ordinal: 3, type: 'response_item', payload: { text: 'new synthetic history' } }) + '\n';
        const link = fsp.link;
        const publish = vi.spyOn(fsp, 'link').mockImplementation(async (source, dest) => {
          await link(source, dest);
          if (dest === f.localParent) fs.appendFileSync(f.parent.file, appended);
        });
        try {
          await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
        } finally { publish.mockRestore(); }
        expect(fs.readFileSync(f.localParent, 'utf8')).toBe(original);
        expect(fs.readFileSync(f.parent.file, 'utf8')).toBe(original + appended);
        if (change === 'truncate source') fs.writeFileSync(f.parent.file, f.parent.contents.slice(0, -1));
        if (change === 'truncate local') fs.writeFileSync(f.localParent, f.parent.contents.slice(0, -1));
        if (change === 'replace prefix') fs.writeFileSync(f.parent.file, original.replace('synthetic', 'different') + appended);
        if (change === 'truncate tail') fs.writeFileSync(f.parent.file, original.slice(0, -1));
        if (change === 'replace tail') fs.writeFileSync(f.parent.file, f.parent.contents + tail.replace('synthetic', 'different') + appended);
        const before = snapshot(root);
        if (change !== 'append') {
          await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
          expect(snapshot(root)).toEqual(before);
          return;
        }
        expect(await binding().prepareCodexResumeSession(id)).toBe(f.child.file);
        expect(fs.readFileSync(f.localParent, 'utf8')).toBe(original);
        expect(fs.readFileSync(f.parent.file, 'utf8')).toBe(original + appended);
        const recovered = snapshot(root);
        expect(await binding().prepareCodexResumeSession(id)).toBe(f.child.file);
        expect(snapshot(root)).toEqual(recovered);
      },
    );

    it('keeps an established local ancestor chain usable without its cross-directory index', async () => {
      const f = await fixture('missing-index');
      fs.copyFileSync(f.parent.file, f.localParent);
      fs.copyFileSync(f.grandparent.file, f.localGrandparent);
      const db = new Database(path.join(path.dirname(path.dirname(f.grandparent.file)), 'state_1.sqlite'));
      try { db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(f.child.file, grandparentId); }
      finally { db.close(); }
      const before = snapshot(root);
      expect(await binding().prepareCodexResumeSession(id)).toBe(f.child.file);
      expect(snapshot(root)).toEqual(before);
    });

    it.each(['missing-index', 'missing-file', 'truncated', 'wrong-metadata', 'other-owner', 'conflicting-copy', 'state-changed', 'outside-directory'] as const)(
      'rejects an unverified indexed ancestor (%s) without publishing history', async scenario => {
        const f = await fixture(scenario);
        if (scenario === 'missing-file') fs.unlinkSync(f.parent.file);
        if (scenario === 'truncated') fs.writeFileSync(f.parent.file, f.parent.contents.slice(0, -1));
        if (scenario === 'wrong-metadata') fs.writeFileSync(f.parent.file, f.parent.contents.replace(parentId, grandparentId));
        if (scenario === 'conflicting-copy') fs.writeFileSync(f.parent.file.replace('T00-00-00-', 'T00-00-01-'), f.parent.contents.replace('synthetic', 'different'));
        if (scenario === 'state-changed') {
          const db = new Database(path.join(f.parentHome, 'state_1.sqlite'));
          try { db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(f.child.file, parentId); }
          finally { db.close(); }
        }
        if (scenario === 'outside-directory') {
          const source = path.dirname(f.parent.file);
          const outside = path.join(root, 'outside');
          fs.renameSync(source, outside);
          fs.symlinkSync(outside, source, 'junction');
        }
        const b = binding();
        const before = fs.readFileSync(f.child.file, 'utf8');
        await expect(b.prepareCodexResumeSession(id)).rejects.toThrow();
        expect(fs.existsSync(f.localParent)).toBe(false);
        expect(fs.existsSync(f.localGrandparent)).toBe(false);
        expect(fs.readFileSync(f.child.file, 'utf8')).toBe(before);
        expect(await index().read(id)).toBe(f.child.file);
      },
    );
  });

  it('registers unindexed existing native history before resume', async () => {
    const home = path.join(h.profile, 'codex-home');
    const file = rollout(home);
    state(home, file);
    expect(await binding().resolveCodexThreadStorage(id)).toEqual({
      historyHome: home,
      sqliteHome: home,
      rolloutPath: file,
    });
    expect(await index().readStorage(id)).toEqual({
      historyHome: home,
      sqliteHome: home,
      rolloutPath: file,
    });
  });
  it.each(['unique', 'shared', 'separate-sqlite', 'ambiguous', 'other-owner', 'wrong-meta', 'missing-history',
    'stale-turn', 'owner-changed', 'concurrent-record', 'write-denied', 'invalid-shape', 'directory-changed',
    'remote-agent', 'remote-share', 'coexisting-remote-agent'] as const)(
    'recovers a zero-filled owner index only from verified native state (%s)',
    async (scenario) => {
      const ownerDb = new Database(':memory:');
      onTestFinished(() => { ownerDb.close(); });
      ownerDb.exec('CREATE TABLE sessions (id TEXT, sdk_session_id TEXT, agent_kind TEXT, remote_host_id TEXT, agent_device_id TEXT); CREATE TABLE messages (session_id TEXT, role TEXT, created_at INTEGER, agent_meta TEXT)');
      const anchor = { turnCompleted: true, nativeForkAnchor: { kind: 'turn', id: 'latest-turn', sdkSessionId: id, agentKind: 'codex' } };
      const primaryDeviceId = scenario === 'remote-agent' ? 'other-device' : scenario === 'remote-share' ? 'share:owner' : null;
      ownerDb.prepare("INSERT INTO sessions VALUES ('task', ?, 'codex', NULL, ?)").run(id, primaryDeviceId);
      ownerDb.prepare("INSERT INTO messages VALUES ('task', 'assistant', 1, ?)").run(JSON.stringify(anchor));
      if (scenario === 'coexisting-remote-agent') {
        ownerDb.prepare("INSERT INTO sessions VALUES ('remote-task', ?, 'codex', NULL, 'other-device')").run(id);
        ownerDb.prepare("INSERT INTO messages VALUES ('remote-task', 'assistant', 2, ?)").run(JSON.stringify(anchor));
      }
      setCurrentDbClient({ query: async (sql: string, params: unknown[]) => ownerDb.prepare(sql).all(...params) } as DbClient, h.owner!);
      const home = scenario === 'shared' ? path.join(h.profile, 'codex-home') :
        legacyCodexAccountHome(h.profile, scenario === 'other-owner' ? 'someone-else' : h.owner, 'account-a');
      const file = rollout(home);
      fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: scenario === 'stale-turn' ? 'old-turn' : 'latest-turn' } }) + '\n');
      const sqliteHome = scenario === 'separate-sqlite' ? legacyCodexAccountHome(h.profile, h.owner, 'account-state') : home;
      fs.mkdirSync(sqliteHome, { recursive: true });
      state(sqliteHome, file);
      if (scenario === 'ambiguous') {
        const second = legacyCodexAccountHome(h.profile, h.owner, 'account-b');
        state(second, rollout(second));
      }
      if (scenario === 'wrong-meta') fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'someone-else' } }));
      if (scenario === 'missing-history') fs.unlinkSync(file);
      const dir = path.join(legacyCodexAccountHome(h.profile, h.owner, 'thread-index'), 'locations');
      fs.mkdirSync(dir, { recursive: true });
      const pointer = path.join(dir, id + '.json');
      const corrupt = scenario === 'invalid-shape' ? Buffer.from('null') : Buffer.alloc(292);
      fs.writeFileSync(pointer, corrupt);
      const b = binding();
      await expect(b.readCodexThreadStorageReadOnly(id)).rejects.toThrow(/index is damaged/i);
      expect(fs.readFileSync(pointer)).toEqual(corrupt);
      if (scenario === 'owner-changed' || scenario === 'concurrent-record') {
        const original = fsp.readdir;
        vi.spyOn(fsp, 'readdir').mockImplementationOnce((async (...args: Parameters<typeof original>) => {
          if (scenario === 'owner-changed') h.generation++;
          else await index().record(id, file, home);
          return Reflect.apply(original, fsp, args);
        }) as typeof original);
        await expect(b.resolveCodexThreadStorage(id)).rejects.toThrow(/index is damaged/i);
        if (scenario === 'owner-changed') expect(fs.readFileSync(pointer)).toEqual(corrupt);
        else expect(await index().read(id)).toBe(file);
      } else if (scenario === 'write-denied') {
        vi.spyOn(fsp, 'writeFile').mockRejectedValueOnce(Object.assign(Error('denied'), { code: 'EACCES' }));
        await expect(b.resolveCodexThreadStorage(id)).rejects.toThrow(/index is damaged/i);
        expect(fs.readFileSync(pointer)).toEqual(corrupt);
      } else if (scenario === 'directory-changed') {
        const native = fs.realpathSync.native;
        vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: string) =>
          p === dir ? path.join(root, 'unexpected-directory') : native(p)) as typeof native);
        const before = snapshot(root);
        await expect(b.resolveCodexThreadStorage(id)).rejects.toThrow(/index is damaged/i);
        expect(snapshot(root)).toEqual(before);
      } else if (['unique', 'shared', 'separate-sqlite', 'invalid-shape', 'coexisting-remote-agent'].includes(scenario)) {
        const before = snapshot(home);
        expect(await b.resolveCodexThreadStorage(id)).toEqual({ historyHome: home, sqliteHome, rolloutPath: file });
        expect(await b.prepareCodexResumeSession(id)).toBe(file);
        expect(await index().read(id)).toBe(file);
        expect(snapshot(home)).toEqual(before);
      } else {
        await expect(b.resolveCodexThreadStorage(id)).rejects.toThrow(/index is damaged/i);
        await expect(b.prepareCodexResumeSession(id)).rejects.toThrow(/index is damaged/i);
        expect(fs.readFileSync(pointer)).toEqual(corrupt);
      }
    },
  );
  it('keeps an unmaterialized indexed path instead of an external copy', async () => {
    const home = path.join(root, 'account-a');
    const file = path.join(home, 'sessions', `rollout-${id}.jsonl`);
    await index().record(id, file, home);
    rollout(process.env.CODEX_HOME!);
    const b = binding();
    expect(await b.resolveCodexThreadStorage(id)).toEqual({
      historyHome: home,
      sqliteHome: home,
      rolloutPath: file,
    });
    expect(await b.prepareCodexResumeSession(id)).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
  });
  it('returns no storage when legacy preparation finds no history', async () => {
    const b = binding();
    expect(await b.resolveCodexThreadStorage(id)).toBeUndefined();
    expect(await b.prepareCodexResumeSession(id)).toBeUndefined();
  });
  it.each(['invalid-index', 'directory-rollout', 'read-error'] as const)(
    'rejects %s without falling back to a different home',
    async (fault) => {
      const home = path.join(root, 'account-a');
      const file = rollout(home);
      await index().record(id, file, home);
      rollout(process.env.CODEX_HOME!);
      if (fault === 'invalid-index')
        fs.writeFileSync(
          path.join(
            legacyCodexAccountHome(h.profile, h.owner, 'thread-index'),
            'locations',
            id + '.json',
          ),
          '{broken',
        );
      else if (fault === 'directory-rollout') {
        fs.unlinkSync(file);
        fs.mkdirSync(file);
      } else
        vi.spyOn(fsp, 'lstat').mockRejectedValueOnce(
          Object.assign(Error('fixture denied'), { code: 'EACCES' }),
        );
      await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow();
    },
  );
  it('rejects a read whose owner changes while the index is being read', async () => {
    const file = rollout(path.join(root, 'account-a'));
    await index().record(id, file, root);
    const b = binding();
    const read = fsp.readFile;
    vi.spyOn(fsp, 'readFile').mockImplementationOnce((async (...args: Parameters<typeof read>) => {
      const result = await Reflect.apply(read, fsp, args);
      h.generation++;
      return result;
    }) as typeof read);
    await expect(b.readCodexThreadStorageReadOnly(id)).rejects.toThrow('owner changed');
  });
  it('rejects a location changed by another process during repair without overwriting it', async () => {
    const file = rollout(path.join(root, 'account-a'));
    await index().record(id, file, root);
    const indexFile = path.join(
      legacyCodexAccountHome(h.profile, h.owner, 'thread-index'),
      'locations',
      id + '.json',
    );
    const newer = {
      threadId: id,
      path: path.join(root, 'other', 'sessions', 'newer.jsonl'),
      sqliteHome: root,
    };
    const read = fsp.readFile;
    let indexReads = 0;
    vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof read>) => {
      if (String(args[0]) === indexFile && ++indexReads === 2)
        fs.writeFileSync(indexFile, JSON.stringify(newer));
      return Reflect.apply(read, fsp, args);
    }) as typeof read);
    await expect(binding().prepareCodexResumeSession(id)).rejects.toThrow('location changed');
    expect(JSON.parse(fs.readFileSync(indexFile, 'utf8'))).toEqual(newer);
  });
  it('records native paths in the current owner index and ignores missing paths', async () => {
    const b = binding();
    const home = path.join(root, 'account-a');
    const file = rollout(home);
    await b.recordCodexThreadLocation(id, home);
    expect(await index().readStorage(id)).toBeUndefined();
    await b.recordCodexThreadLocation(id, home, file);
    expect(await index().readStorage(id)).toEqual({
      historyHome: home,
      sqliteHome: home,
      rolloutPath: file,
    });
  });
  it('preserves ownerless writes as no-ops without opening a Host login path', async () => {
    h.owner = null;
    const b = binding();
    const home = path.join(h.profile, 'codex-home');
    const file = rollout(home);
    const before = snapshot(root);
    expect(await b.resolveCodexThreadStorage(id)).toBeUndefined();
    expect(await b.prepareCodexResumeSession(id)).toBeUndefined();
    await b.recordCodexThreadLocation(id, root, file);
    expect(await b.resolveCodexThreadStorage(id, { readOnly: true })).toEqual({
      historyHome: home,
      sqliteHome: home,
      rolloutPath: file,
    });
    expect(snapshot(root)).toEqual(before);
  });
  it('retains shared codex-home imported history while skipping external discovery under skipLegacyDiscovery', async () => {
    const b = binding();
    const sharedHome = path.join(h.profile, 'codex-home');
    const importedFile = path.join(sharedHome, 'sessions', `rollout-imported-${id}.jsonl`);
    fs.mkdirSync(path.dirname(importedFile), { recursive: true });
    fs.writeFileSync(
      importedFile,
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-11-14T00:00:00Z',
        payload: {
          id,
          timestamp: '2026-11-14T00:00:00Z',
          cwd: root,
          originator: 'codex_cli_rs',
          source: 'cli',
          model_provider: 'openai',
        },
      }) + '\n',
    );
    expect(await b.resolveCodexThreadStorage(id, { skipLegacyDiscovery: true })).toEqual({
      historyHome: sharedHome,
      sqliteHome: sharedHome,
      rolloutPath: importedFile,
    });

    const externalId = '22222222-2222-4222-8222-222222222222';
    const externalHome = path.join(root, 'external-codex');
    const externalFile = path.join(
      externalHome,
      'sessions',
      `rollout-2026-11-14T00-00-00-${externalId}.jsonl`,
    );
    fs.mkdirSync(path.dirname(externalFile), { recursive: true });
    fs.writeFileSync(
      externalFile,
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-11-14T00:00:00Z',
        payload: {
          id: externalId,
          timestamp: '2026-11-14T00:00:00Z',
          cwd: root,
          originator: 'codex_cli_rs',
          source: 'cli',
          model_provider: 'openai',
        },
      }) + '\n',
    );
    const sharedDb = new Database(path.join(sharedHome, 'state_1.sqlite'));
    sharedDb.exec(
      'CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, source TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL, approval_mode TEXT NOT NULL, tokens_used INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, archived_at INTEGER, model TEXT, reasoning_effort TEXT, thread_source TEXT, originator TEXT)',
    );
    sharedDb.close();
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = externalHome;
    try {
      expect(await b.resolveCodexThreadStorage(externalId, { skipLegacyDiscovery: true })).toBeUndefined();
      expect(await index().readStorage(externalId)).toBeUndefined();
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });
});
it('reads Desktop profile changes at call time and refuses a closed Host runtime', async () => {
  expect(getDesktopCodexHome()).toBe(path.join(h.profile, 'codex-home'));
  const b = host();
  b.close();
  await expect(b.resolveCodexThreadStorage(id)).rejects.toThrow('CODEX_RUNTIME_OWNER_CHANGED');
  h.profile = path.join(root, 'other-profile');
  expect(getDesktopCodexHome()).toBe(path.join(h.profile, 'codex-home'));
});

it('reads late Desktop exports when a storage operation runs', async () => {
  const session = sessionState.getActiveAppSession();
  vi.spyOn(sessionState, 'getActiveAppSession').mockReturnValue({
    ...session,
    mode: 'signed-out',
    dataOwnerId: null,
    generation: 2,
  });
  vi.spyOn(sessionState, 'activeOwnerScopeKey').mockReturnValue('signed-out:none:2');
  const expected = {
    historyHome: path.join(root, 'late-history'),
    sqliteHome: path.join(root, 'late-state'),
    rolloutPath: path.join(root, 'late-history', 'sessions', 'fixture.jsonl'),
  };
  const reader = vi
    .spyOn(localSessions, 'readCodexThreadStorageForArchiveAsync')
    .mockResolvedValue(expected);
  expect(await desktop.readCodexThreadStorageReadOnly(id)).toEqual(expected);
  expect(reader).toHaveBeenCalledExactlyOnceWith(id);
});
