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
