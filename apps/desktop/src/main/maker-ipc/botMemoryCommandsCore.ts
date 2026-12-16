import { createHash } from 'node:crypto';
import type { DbClient } from '../localDb/client/DbClient.js';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { MakerMemoryManager } from '@cindy/maker-core';
import { throwIpcError, requireObject } from '../utils/ipcValidate.js';
import { readText } from '../localDb/ipc/botProfileWriterCore.js';
import { captureWorkspaceResources } from '../workspace-migration/service.js';
import type { createBotMemoryService } from './botMemoryService.js';
import { botProfileDir } from './botProfileFolder.js';
import { captureBotResourceRoot } from './botReadStateCore.js';

type Memory = ReturnType<typeof createBotMemoryService>;
type ResourceGuard = ReturnType<typeof captureBotResourceRoot>;
export interface BotMemoryAdmission {
  userDataDir: string;
  assertCurrent(): void;
  assertDelivery?(): void;
  assertRetained?(): void;
  assertWriteAllowed?(): void;
}
const WORKSPACE_UNAVAILABLE = 'Companion workspace is unavailable or changed; reconnect it and retry';

async function captureMovedWorkspace(userDataDir: string, botId: string) {
  const logical = path.join(botProfileDir(userDataDir, botId), 'workspace');
  try {
    const captured = await captureWorkspaceResources(userDataDir, botId);
    if (captured.directory === logical) return { logical };
    return { logical, directory: captured.directory, assertCurrent: captured.assertCurrent, guard: captureBotResourceRoot(captured.directory) };
  } catch {
    return { logical, unavailable: true };
  }
}

function within(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) ? relative : undefined;
}

export function createBotMemoryCommands(memory: Memory, capture: (write: boolean) => BotMemoryAdmission, passive?: () => boolean) {
  async function run<T>(write: boolean, botId: string, filename: unknown, operation: (check: () => void, retained: () => void) => Promise<T>) {
    const scope = capture(write);
    const parent = path.dirname(scope.userDataDir);
    const anchor = path.basename(parent) === 'owners' ? path.dirname(parent) : scope.userDataDir;
    const guard = captureBotResourceRoot(anchor);
    guard(scope.userDataDir);
    const indexAdmission = (scope as BotMemoryAdmission & { canIndex?: () => boolean }).canIndex;
    if (indexAdmission) guard(path.join(botProfileDir(scope.userDataDir, botId), 'memories'));
    let directoryAtWrite: string | undefined;
    const workspace = await captureMovedWorkspace(scope.userDataDir, botId);
    const checkWrite = () => {
      if (passive?.()) throwIpcError('PRECONDITION_FAILED', 'Profile is read only');
      scope.assertWriteAllowed?.();
    };
    const check = () => {
      scope.assertCurrent();
      if (write) checkWrite();
    };
    const retained = scope.assertRetained
      ? () => {
        if (passive?.()) throwIpcError('PRECONDITION_FAILED', 'Profile is read only');
        scope.assertRetained!();
        if (indexAdmission) verifyDirectory();
      }
      : check;
    const placement = (directory: string): [string, ResourceGuard] => {
      const relative = within(workspace.logical, directory);
      if (relative === undefined) return [directory, guard];
      if (workspace.unavailable) throwIpcError('PRECONDITION_FAILED', WORKSPACE_UNAVAILABLE);
      if (!workspace.directory) return [directory, guard];
      try { workspace.assertCurrent(); } catch { throwIpcError('PRECONDITION_FAILED', WORKSPACE_UNAVAILABLE); }
      return [path.join(workspace.directory, relative), workspace.guard];
    };
    const checkStore = (directory?: string, opening = false) => {
      check();
      if (!directory) return;
      if (opening && !write) checkWrite();
      if (within(scope.userDataDir, directory) === undefined)
        throwIpcError('PRECONDITION_FAILED', 'Memory directory outside the active account');
      const [target, pathGuard] = placement(directory);
      pathGuard(target);
      for (const name of ['MEMORY.md', 'meta.json', 'fts.db', 'fts.db-shm', 'fts.db-wal', 'fts.db-journal', '.cindy-memory-migration-v1.json', '.cindy-memory-merged-v1.json']) {
        pathGuard(path.join(target, name), true);
      }
      if (!opening && typeof filename === 'string') pathGuard(path.join(target, filename), true);
      else {
        let names: string[];
        try { names = readdirSync(target); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        for (const name of names) if (name.endsWith('.md')) pathGuard(path.join(target, name), true);
      }
    };
    const verifyDirectory = () => {
      if (!directoryAtWrite) return;
      const [target, pathGuard] = placement(directoryAtWrite);
      pathGuard(target);
      if (typeof filename === 'string') pathGuard(path.join(target, filename), true);
    };
    if (write && indexAdmission) Object.assign(retained, {
      canIndex: () => { verifyDirectory(); return indexAdmission(); },
    });
    return MakerMemoryManager.withRequestAdmission((directory, opening) => {
      checkStore(directory, opening);
      if (directory) directoryAtWrite = directory;
    }, async () => {
      const result = await operation(check, retained);
      if (indexAdmission) verifyDirectory();
      if (write) (scope.assertDelivery ?? scope.assertCurrent)();
      else check();
      return result;
    });
  }
  const id = (value: unknown) => readText(value, 'botId', 128, true);
  return {
    lesson(raw: unknown, client: () => DbClient | undefined, isShadowed?: (botId: string) => boolean) {
      const input = requireObject(raw);
      const botId = id(input.botId);
      if (isShadowed?.(botId)) throwIpcError('PERMISSION_DENIED', 'Local buddy required');
      const sessionId = readText(input.sessionId, 'sessionId', 128, true);
      const messageId = readText(input.messageId, 'messageId', 128, true);
      const text = readText(input.body, 'body', 280, true).trim();
      const normalized = text.normalize('NFKC').toLowerCase().replace(/[\s。.!！]+/gu, '');
      if (!normalized || /[\r\n]/.test(text)) throwIpcError('INVALID_PARAMS', 'Invalid lesson');
      const key = 'lesson_' + createHash('sha256').update(normalized).digest('hex').slice(0, 32);
      return run(true, botId, `reference_import_${key}_0.md`, async (check, retained) => {
        const authorize = async () => {
          check();
          const db = client();
          if (!db) throwIpcError('PRECONDITION_FAILED', 'Companion unavailable');
          const [allowed] = await db.query<{ ok: number }>(`SELECT 1 AS ok FROM bot_profiles p
            JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
            JOIN bot_session_links l ON l.bot_id = p.id
            JOIN sessions s ON s.id = l.session_id
            JOIN messages m ON m.session_id = s.id
            WHERE p.id = ? AND s.id = ? AND m.id = ? AND p.status = 'active' AND p.hidden_at IS NULL
              AND s.source = 'bot' AND s.status = 'active' AND l.archived_at IS NULL
              AND ((l.role = 'canonical' AND p.canonical_session_id = s.id)
                OR (l.role = 'thread' AND l.route_key GLOB 'buddy-chat:*'))
              AND m.role = 'assistant' AND m.rewind_at IS NULL AND m.created_at > coalesce(s.cleared_at, 0)
              AND json_valid(v.capabilities_json) AND coalesce(json_extract(v.capabilities_json, '$.memory'), 1) = 1`,
          [botId, sessionId, messageId]);
          check();
          if (!allowed) throwIpcError('PRECONDITION_FAILED', 'Lesson source unavailable');
        };
        await authorize();
        await memory.importDocument(botId, key, text, text, 'reference', { authorize, check, retained });
      });
    },
    list(bot: unknown, query?: unknown) {
      const botId = id(bot);
      return run(false, botId, undefined, () => memory.list(botId, query == null ? '' : readText(query, 'query', 200), { includeCoreMemory: true }));
    },
    read(bot: unknown, filename: unknown) {
      const botId = id(bot);
      return run(false, botId, filename, () => memory.read(botId, filename));
    },
    update(raw: unknown) {
      const body = requireObject(raw);
      if (typeof body.title !== 'string' || typeof body.body !== 'string') throwIpcError('INVALID_PARAMS', 'Invalid memory');
      const input = { botId: id(body.botId), title: body.title, body: body.body, filename: body.filename as string, expectedUpdatedAt: body.expectedUpdatedAt as string };
      return run(true, input.botId, input.filename, (check, retained) => memory.update(input, check, retained));
    },
    delete(raw: unknown) {
      const body = requireObject(raw);
      const input = { botId: id(body.botId), filename: body.filename as string, expectedUpdatedAt: body.expectedUpdatedAt as string };
      return run(true, input.botId, input.filename, (check, retained) => memory.delete(input, check, retained));
    },
  };
}
