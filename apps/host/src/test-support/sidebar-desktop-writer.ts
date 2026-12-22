import fs from 'node:fs';
import path from 'node:path';

import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { initLogger } from '../../../desktop/src/main/logger.ts';
import { setProjectHidden } from '../../../desktop/src/main/sidebarSettingsStoreCore.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';

const [root, projectKey] = process.argv.slice(2);
configureUserDataDir(root!);
initLogger({ logDir: path.join(root!, 'desktop-logs'), level: 'warn', isPackaged: true, version: 'sidebar-fixture' });
commitVolatileAppSession('cloud', 'user-1');

let held = false;
const changed = await setProjectHidden({ ...getActiveDataOwnerPushStamp(), projectKey, hidden: true }, () => {
  if (held) return;
  held = true;
  fs.writeSync(1, 'holding\n');
  fs.readSync(0, Buffer.alloc(1));
});
fs.writeSync(1, `${JSON.stringify({ changed })}\n`);
