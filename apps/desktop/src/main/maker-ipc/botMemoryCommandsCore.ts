import { readdirSync } from 'node:fs';
import path from 'node:path';
import { MakerMemoryManager } from '@cindy/maker-core';
import { throwIpcError, requireObject } from '../utils/ipcValidate.js';
import { readText } from '../localDb/ipc/botProfileWriterCore.js';
import type { createBotMemoryService } from './botMemoryService.js';
import { captureBotResourceRoot } from './botReadStateCore.js';

type Memory = ReturnType<typeof createBotMemoryService>;
export interface BotMemoryAdmission {
  userDataDir: string;
  assertCurrent(): void;
  assertDelivery?(): void;
  assertWriteAllowed?(): void;
}
export function createBotMemoryCommands(memory: Memory, capture: (write: boolean) => BotMemoryAdmission, passive?: () => boolean) {
  function run<T>(write: boolean, filename: unknown, operation: (check: () => void) => Promise<T>) {
    const scope = capture(write);
    const parent = path.dirname(scope.userDataDir);
    const anchor = path.basename(parent) === 'owners' ? path.dirname(parent) : scope.userDataDir;
    const guard = captureBotResourceRoot(anchor);
    guard(scope.userDataDir);
    const checkWrite = () => {
      if (passive?.()) throwIpcError('PRECONDITION_FAILED', 'Profile is read only');
      scope.assertWriteAllowed?.();
    };
    const check = () => {
      scope.assertCurrent();
      if (write) checkWrite();
    };
    const checkStore = (directory?: string, opening = false) => {
      check();
      if (!directory) return;
      if (opening && !write) checkWrite();
      const relative = path.relative(scope.userDataDir, directory);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
        throwIpcError('PRECONDITION_FAILED', 'Memory directory outside the active account');
      guard(directory);
      for (const name of ['MEMORY.md', 'meta.json', 'fts.db', 'fts.db-shm', 'fts.db-wal', 'fts.db-journal', '.cindy-memory-migration-v1.json', '.cindy-memory-merged-v1.json']) {
        guard(path.join(directory, name), true);
      }
      if (!opening && typeof filename === 'string') guard(path.join(directory, filename), true);
      else {
        let names: string[];
        try { names = readdirSync(directory); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        for (const name of names) if (name.endsWith('.md')) guard(path.join(directory, name), true);
      }
    };
    return MakerMemoryManager.withRequestAdmission(checkStore, async () => {
      const result = await operation(check);
      if (write) (scope.assertDelivery ?? scope.assertCurrent)();
      else check();
      return result;
    });
  }
  const id = (value: unknown) => readText(value, 'botId', 128, true);
  return {
    list(bot: unknown, query?: unknown) {
      return run(false, undefined, () => memory.list(id(bot), query == null ? '' : readText(query, 'query', 200), { includeCoreMemory: true }));
    },
    read(bot: unknown, filename: unknown) {
      return run(false, filename, () => memory.read(id(bot), filename));
    },
    update(raw: unknown) {
      const body = requireObject(raw);
      if (typeof body.title !== 'string' || typeof body.body !== 'string') throwIpcError('INVALID_PARAMS', 'Invalid memory');
      const input = { botId: id(body.botId), title: body.title, body: body.body, filename: body.filename as string, expectedUpdatedAt: body.expectedUpdatedAt as string };
      return run(true, input.filename, check => memory.update(input, check));
    },
    delete(raw: unknown) {
      const body = requireObject(raw);
      const input = { botId: id(body.botId), filename: body.filename as string, expectedUpdatedAt: body.expectedUpdatedAt as string };
      return run(true, input.filename, check => memory.delete(input, check));
    },
  };
}
