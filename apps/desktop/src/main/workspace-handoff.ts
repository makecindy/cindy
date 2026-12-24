import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface Participant {
  app: string;
  task: string;
}

export interface WorkspacePair {
  owner: Participant;
  other: Participant;
  revision: string;
  shareReplies: boolean;
}

interface State extends WorkspacePair {
  identity: string;
  incoming: string;
  outgoing: string;
}

export interface WorkspaceTurn {
  shareReplies: boolean;
  context?: string;
  finish(delivered: boolean, summary?: string): void;
}

const limit = 4096;
const broken = '此目录的交接记录无法验证，请检查本机配对状态后再试。';

function valid(peer: Participant) {
  return peer && typeof peer.app === 'string' && typeof peer.task === 'string' && /^[a-z][a-z0-9._-]{0,47}$/.test(peer.app) && /^[A-Za-z0-9._-]{1,180}$/.test(peer.task);
}

function home() {
  const base = process.env.WORKSPACE_HANDOFF_HOME || join(homedir(), '.workspace-handoff');
  if (!isAbsolute(base)) throw new Error('交接数据目录需要使用绝对路径。');
  return join(base, 'v1');
}

function canonical(dir: string) {
  const value = realpathSync.native(dir);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function identity(dir: string) {
  const st = statSync(dir, { bigint: true });
  if (!st.isDirectory()) throw new Error(broken);
  return [st.dev, st.ino].join('/');
}

function databasePath(root: string) {
  return join(home(), createHash('sha256').update(root).digest('hex') + '.sqlite');
}

function pairedRoot(cwd: string) {
  if (!lstatSync(home(), { throwIfNoEntry: false })) return;
  if (!statSync(cwd, { throwIfNoEntry: false })) return;
  let dir = canonical(cwd);
  for (;;) {
    const file = lstatSync(databasePath(dir), { throwIfNoEntry: false });
    if (file) {
      if (!file.isFile()) throw new Error(broken);
      return dir;
    }
    if (dirname(dir) === dir || lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) return;
    dir = dirname(dir);
  }
}

function explain(error: unknown) {
  const code = (error as { errcode?: number })?.errcode;
  if (code === 5 || code === 6) return new Error('这个工作区有回合正在运行，请等它结束后再切换。');
  return error;
}

function open(root: string, write: boolean) {
  const db = new DatabaseSync(databasePath(root));
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON');
    if (write) db.exec('BEGIN IMMEDIATE');
    return db;
  } catch (e) {
    db.close();
    throw explain(e);
  }
}

function read(db: DatabaseSync, root: string): State | undefined {
  const row = db.prepare('SELECT data FROM pairing WHERE id=1').get();
  if (!row) return;
  if (typeof row.data !== 'string' || row.data.length > 65536) throw new Error(broken);
  const state: State = JSON.parse(row.data);
  if (!state || !valid(state.owner) || !valid(state.other) || typeof state.revision !== 'string' ||
      typeof state.shareReplies !== 'boolean' || typeof state.incoming !== 'string' ||
      typeof state.outgoing !== 'string' || !state.revision || typeof state.identity !== 'string') throw new Error(broken);
  if (state.identity !== identity(root)) throw new ReplacedWorkspaceError(state.revision);
  return state;
}

export class ReplacedWorkspaceError extends Error {
  readonly revision: string;
  constructor(revision: string) {
    super('这个路径已换成另一个工作区，请先在本机交接入口清除旧配对。');
    this.revision = revision;
  }
}

export function forgetReplacedWorkspace(cwd: string, revision: string) {
  const root = canonical(cwd);
  if (pairedRoot(root) !== root) throw new Error('请在原工作区的根目录操作。');
  const db = open(root, true);
  try {
    try {
      read(db, root);
    } catch (err) {
      if (!(err instanceof ReplacedWorkspaceError) || err.revision !== revision) throw err;
      db.exec('DELETE FROM pairing WHERE id=1; COMMIT');
      return;
    }
    throw new Error('目录已恢复或配对已更改，请刷新后再操作。');
  } finally {
    db.close();
  }
}

function save(db: DatabaseSync, state: State): WorkspacePair {
  state.revision = randomUUID();
  db.prepare('INSERT OR REPLACE INTO pairing (id,data) VALUES (1,?)').run(JSON.stringify(state));
  const { owner, other, revision, shareReplies } = state;
  return { owner, other, revision, shareReplies };
}

function checkGitRoot(cwd: string) {
  const git = lstatSync(join(cwd, '.git'), { throwIfNoEntry: false });
  if (!git || !(git.isDirectory() || git.isFile())) throw new Error('只能配对本机 Git 工作区根目录。');
}

function change<T>(cwd: string, revision: string | undefined, update: (db: DatabaseSync, root: string, state?: State) => T): T {
  const root = canonical(cwd);
  const found = pairedRoot(root);
  if (found && found !== root) throw new Error('请在配对的工作区根目录操作。');
  if (!found && revision !== undefined) throw new Error('此目录没有配对。');
  if (!found) mkdirSync(home(), { recursive: true, mode: 0o700 });
  const db = open(root, true);
  try {
    if (!found) db.exec('CREATE TABLE IF NOT EXISTS pairing (id INTEGER PRIMARY KEY CHECK (id=1), data TEXT NOT NULL)');
    const state = read(db, root);
    if (revision === undefined && state) throw new Error('工作区已经配对，请先解除原配对。');
    if (revision !== undefined && state?.revision !== revision) throw new Error('交接状态已改变，请刷新后再操作。');
    const result = update(db, root, state);
    db.exec('COMMIT');
    return result;
  } catch (e) {
    throw explain(e);
  } finally {
    db.close();
  }
}

interface Discovery {
  until: number;
  id: string;
  peers: Participant[];
}

function discovery(db: DatabaseSync, root: string): Discovery | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='discovery'").get()) return;
  const row = db.prepare('SELECT * FROM discovery WHERE id=1').get();
  if (!row || Number(row.until) < Date.now() || row.identity !== identity(root)) return;
  const peers: Participant[] = JSON.parse(String(row.peers));
  if (!Array.isArray(peers) || !peers.every(valid)) throw new Error(broken);
  return { until: Number(row.until), id: String(row.challenge), peers };
}

export function discoverWorkspace(cwd: string) {
  checkGitRoot(cwd);
  return change(cwd, undefined, (db, root) => {
    db.exec('CREATE TABLE IF NOT EXISTS discovery (id INTEGER PRIMARY KEY, identity TEXT, until INTEGER, challenge TEXT, peers TEXT)');
    db.prepare('INSERT OR REPLACE INTO discovery VALUES (1,?,?,?,?)')
      .run(identity(root), Date.now() + 600_000, randomUUID(), '[]');
  });
}

export function cancelDiscovery(cwd: string, challenge: string) {
  change(cwd, undefined, (db, root) => {
    if (discovery(db, root)?.id !== challenge) throw new Error('任务发现已结束或已重新开始，请刷新后再试。');
    db.exec('DELETE FROM discovery');
  });
}

export function workspaceCandidates(cwd: string): Discovery | undefined {
  const root = pairedRoot(cwd);
  if (!root) return;
  const db = open(root, false);
  try {
    return discovery(db, root);
  } finally {
    db.close();
  }
}

export function pairWorkspace(cwd: string, owner: Participant, other: Participant, shareReplies = false, challenge?: string): WorkspacePair {
  if (!valid(owner) || !valid(other) || owner.app === other.app) throw new Error('请指定两个不同应用中的有效任务。');
  checkGitRoot(cwd);
  return change(cwd, undefined, (db, root) => {
    const pending = discovery(db, root);
    if (challenge !== undefined || pending) {
      if (!pending || pending.id !== challenge || ![owner, other].every(
        p => pending.peers.some(peer => peer.app === p.app && peer.task === p.task),
      )) throw new Error('请先在两个任务里分别完成一轮，再从最新列表选择。');
      db.exec('DELETE FROM discovery');
    }
    return save(db, { identity: identity(root), owner, other, shareReplies, revision: '', incoming: '', outgoing: '' });
  });
}

export function workspaceStatus(cwd: string): WorkspacePair | undefined {
  const root = pairedRoot(cwd);
  if (!root) return;
  const db = open(root, false);
  try {
    const state = read(db, root);
    if (!state) return;
    const { owner, other, revision, shareReplies } = state;
    return { owner, other, revision, shareReplies };
  } finally {
    db.close();
  }
}

export function isPairedWorkspace(cwd: string) {
  return workspaceStatus(cwd) !== undefined;
}

function append(before: string, more: string) {
  return [before, more.trim()].filter(Boolean).join('\n\n').slice(-limit);
}

export function transferWorkspace(cwd: string, revision: string, note = ''): WorkspacePair {
  if (!revision || note.length > limit) throw new Error('请提供有效的交接版本和不超过 4096 字的说明。');
  return change(cwd, revision, (db, _, state) => {
    if (!state) throw new Error(broken);
    return save(db, { ...state, owner: state.other, other: state.owner,
      incoming: append(state.outgoing, note), outgoing: state.incoming });
  });
}

export function unlinkWorkspace(cwd: string, revision: string) {
  if (!revision) throw new Error('请先确认当前配对。');
  change(cwd, revision, (db) => { db.exec('DELETE FROM pairing WHERE id=1'); });
}

export function enterWorkspace(cwd: string, app: string, task: string): WorkspaceTurn | undefined {
  const root = pairedRoot(cwd);
  if (!root) return;
  const db = open(root, true);
  try {
    const state = read(db, root);
    if (!state) {
      const pending = discovery(db, root);
      if (!pending || !valid({ app, task })) {
        db.close();
        return;
      }
      let closed = false;
      return {
        shareReplies: false,
        finish(delivered) {
          if (closed) return;
          closed = true;
          try {
            if (!delivered || Date.now() > pending.until) return;
            const peers = pending.peers.filter(peer => peer.app !== app || peer.task !== task);
            db.prepare('UPDATE discovery SET peers=? WHERE id=1').run(JSON.stringify([...peers, { app, task }].slice(-24)));
            db.exec('COMMIT');
          } finally {
            db.close();
          }
        },
      };
    }
    if (state.owner.app !== app || state.owner.task !== task) {
      throw new Error('工作区由其他任务接手，请先在本机切回当前任务。');
    }
    let closed = false;
    return {
      shareReplies: state.shareReplies,
      context: state.incoming || undefined,
      finish(delivered, summary) {
        if (closed) return;
        closed = true;
        try {
          if (!delivered) return;
          state.incoming = '';
          if (summary && state.shareReplies) state.outgoing = append(state.outgoing, summary.slice(0, 1500));
          save(db, state);
          db.exec('COMMIT');
        } finally {
          db.close();
        }
      },
    };
  } catch (e) {
    db.close();
    throw explain(e);
  }
}
