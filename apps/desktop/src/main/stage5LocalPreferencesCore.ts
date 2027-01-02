import { formatLocalAgentConnectionCode, type LocalAgentDeveloperConnection } from '../shared/localAgent.js';
import fs from 'node:fs';
import path from 'node:path';
import { resolveApprovedUserDataRoot } from './utils/approvedUserDataRoot.js';
import { pinDirectory, replacePinnedSibling } from './utils/pinnedDirectory.js';
import { randomUUID } from 'node:crypto';
import { validLlamaCppRepo } from '../shared/llamaCpp.js';
import { selectGgufShards, type HfRepository } from './local-model-runtime/llamaCppAssetsCore.js';

export function acceptLegalTerms(version: string, ports: {
  acceptSession(version: string): void;
  alreadySaved(): boolean;
  save(version: string): void;
  saved(): void;
  persistFailed(error: unknown): void;
}, check: () => void) {
  check();
  try {
    if (ports.alreadySaved()) {
      check();
      ports.acceptSession(version);
      return;
    }
    check();
    ports.save(version);
    ports.acceptSession(version);
    ports.saved();
  } catch (error) {
    check();
    ports.persistFailed(error);
    ports.acceptSession(version);
  }
}

export function createLspPreferences(filePath: () => string, log: {
  info(message: string, meta: Record<string, unknown>): void;
  warn(message: string, meta: Record<string, unknown>): void;
}) {
  let cached: { enabled: boolean } | undefined;
  function read(check?: () => void) {
    if (cached) return cached;
    const file = filePath();
    try {
      if (fs.existsSync(file)) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        cached = { enabled: raw?.enabled === true };
        log.info('lsp mode settings loaded', { ...cached, path: file });
        return cached;
      }
    } catch (error) {
      log.warn('lsp-mode-settings.json read failed', { path: file });
      if (!check) return { enabled: false };
      check();
      try { fs.unlinkSync(file); } catch {}
    }
    return cached = { enabled: false };
  }
  function writePinned(file: string, bytes: string, parent: Pick<fs.BigIntStats, 'dev' | 'ino'>, check: () => void) {
    const directory = path.dirname(file);
    const initialResolution = resolveApprovedUserDataRoot(directory);
    if (initialResolution.status === 'invalidated' || initialResolution.status === 'missing') {
      throw new Error('LSP settings directory changed');
    }
    const pinned = pinDirectory(directory, directory);
    const target = path.join(pinned.path, path.basename(file));
    const tmp = target + '.' + randomUUID() + '.tmp';
    let identity: fs.BigIntStats | undefined;
    let published = false;
    function checkParent() {
      check();
      const live = resolveApprovedUserDataRoot(directory);
      let now: fs.BigIntStats;
      if (initialResolution.status === 'approved') {
        if (live.status !== 'approved'
            || live.physicalPath !== initialResolution.physicalPath
            || live.logicalStat.dev !== initialResolution.logicalStat.dev
            || live.logicalStat.ino !== initialResolution.logicalStat.ino)
          throw new Error('LSP settings directory changed');
        now = live.physicalStat;
      } else {
        if (live.status !== 'not-approved') throw new Error('LSP settings directory changed');
        now = fs.lstatSync(directory, { bigint: true });
      }
      if (filePath() !== file || !now.isDirectory() || !parent.ino || parent.dev !== pinned.stat.dev
          || parent.ino !== pinned.stat.ino || now.dev !== parent.dev || now.ino !== parent.ino)
        throw new Error('LSP settings directory changed');
    }
    function ownedTemporary() {
      const current = fs.lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
      return identity && current?.isFile() && identity.ino !== 0n && current.ino === identity.ino
        && current.dev === identity.dev && current.birthtimeNs === identity.birthtimeNs;
    }
    try {
      checkParent();
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        identity = fs.fstatSync(fd, { bigint: true });
        checkParent();
        if (!ownedTemporary()) throw new Error('LSP settings temporary file changed');
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      checkParent();
      if (!ownedTemporary()) throw new Error('LSP settings temporary file changed');
      replacePinnedSibling(tmp, target, identity.ino, true);
      published = true;
    } finally {
      try {
        if (!published && identity && ownedTemporary()) fs.unlinkSync(tmp);
      } finally { pinned.close(); }
    }
  }
  function write(enabled: boolean, check: () => void, parent?: Pick<fs.BigIntStats, 'dev' | 'ino'>) {
    if (typeof enabled !== 'boolean') throw new Error('INVALID_PARAMS');
    check();
    if (!parent) read(check);
    const file = filePath();
    const bytes = JSON.stringify({ enabled }, null, 2);
    if (parent) writePinned(file, bytes, parent, check);
    else {
      const tmp = file + '.' + randomUUID() + '.tmp';
      check();
      fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
      try {
        check();
        fs.renameSync(tmp, file);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    cached = { enabled };
    log.info('lsp mode setting written', { enabled });
  }
  return { read, write, invalidate() { cached = undefined; } };
}

export interface DeveloperServerSnapshot {
  development: boolean;
  ownerAvailable: boolean;
  failure?: 'host-in-use' | 'failed';
  started: boolean;
  ready?: { port: number; instance: string };
}

export async function developerConnection(
  readOriginalServer: () => Promise<DeveloperServerSnapshot>, check: () => void,
): Promise<LocalAgentDeveloperConnection | null> {
  check();
  const state = await readOriginalServer();
  check();
  if (!state.development) return null;
  if (!state.ownerAvailable) return { state: 'owner-unavailable' };
  if (state.failure) return { state: state.failure };
  if (!state.started) return { state: 'stopped' };
  if (!state.ready) return { state: 'starting' };
  return { state: 'ready', code: formatLocalAgentConnectionCode(state.ready) };
}

export async function listLlamaRepositoryFiles(repo: unknown,
  resolve: (repo: string, signal: AbortSignal) => Promise<HfRepository>, check: () => void, signal?: AbortSignal,
) {
  check();
  if (!validLlamaCppRepo(repo)) throw new Error('INVALID_MODEL');
  const deadline = AbortSignal.timeout(30_000);
  const budget = signal ? AbortSignal.any([signal, deadline]) : deadline;
  budget.throwIfAborted();
  const { files } = await resolve(repo, budget);
  check();
  budget.throwIfAborted();
  return files.filter(f => !/-\d{5}-of-\d{5}\.gguf$/.test(f.name) || /-00001-of-\d{5}\.gguf$/.test(f.name))
    .map(({ name }) => ({ name, size: selectGgufShards(files, name).reduce((sum, shard) => sum + shard.size, 0) }));
}
