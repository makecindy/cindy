import { formatLocalAgentConnectionCode, type LocalAgentDeveloperConnection } from '../shared/localAgent.js';
import fs from 'node:fs';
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
  ports.acceptSession(version);
  try {
    if (ports.alreadySaved()) return;
    check();
    ports.save(version);
    ports.saved();
  } catch (error) {
    check();
    ports.persistFailed(error);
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
  function write(enabled: boolean, check: () => void) {
    if (typeof enabled !== 'boolean') throw new Error('INVALID_PARAMS');
    check();
    read(check);
    const file = filePath();
    const tmp = file + '.' + randomUUID() + '.tmp';
    check();
    fs.writeFileSync(tmp, JSON.stringify({ enabled }, null, 2), { flag: 'wx', mode: 0o600 });
    try {
      check();
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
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
