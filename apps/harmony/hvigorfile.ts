import { appTasks } from '@ohos/hvigor-ohos-plugin';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

execFileSync(process.execPath, [join(__dirname, 'tools/build-protocol.mjs')], { stdio: 'inherit' });
execFileSync(process.execPath, [join(__dirname, 'tools/build-agent-net.mjs')], { stdio: 'inherit' });
export default { system: appTasks, plugins: [] };
