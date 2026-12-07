/**
 * runStore.ts —— learn run 状态的持久化({ownerRoot}/learn/runs.json)。
 *
 * run 是短生命周期、单机、量极小的状态,不进 DB(无 drizzle 迁移):
 * JSON 文件 + write-temp-then-rename 原子写足够。跨重启保留 awaiting-review
 * 的提案;单进程单 controller 串行写,无并发竞争。
 */

import fs from 'node:fs';
import path from 'node:path';

import { ownerScopedUserDataPath } from '../appSessionState';
import { createLogger } from '../logger';
import { LearnRunStore as LearnRunStoreCore } from './runStoreCore';

const log = createLogger('learn-host:store');

function runsFile(): string {
  return ownerScopedUserDataPath('learn', 'runs.json');
}

export class LearnRunStore extends LearnRunStoreCore {
  constructor() {
    super({
      read: () => fs.promises.readFile(runsFile(), 'utf8'),
      warn: (...args) => log.warn(...args),
      async write(payload) {
        const file = runsFile();
        const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        try {
          await fs.promises.mkdir(path.dirname(file), { recursive: true });
          await fs.promises.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
          await fs.promises.rename(tmp, file);
        } catch (err) {
          log.warn('persist runs.json failed:', err);
          await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
        }
      },
    });
  }
}
