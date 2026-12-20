import { fileURLToPath } from 'node:url';
import { spawnResidentProcess } from '../../resident-process.ts';

const script = `const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
process.stdout.write(JSON.stringify({ pid: process.pid, child: child.pid }) + '\\n');
setInterval(() => {}, 1000);`;
const command = `${JSON.stringify(process.execPath)} -e "eval(Buffer.from('${Buffer.from(script).toString('base64')}', 'base64').toString())"`;
const owner = fileURLToPath(new URL(`../../../../../native/posix-resident-owner/dist/${process.platform}-${process.arch}/cindy-resident-owner`, import.meta.url));
const owned = spawnResidentProcess(command, undefined, process.env, undefined, owner);
owned.child.stdout.pipe(process.stdout);
owned.child.stderr.pipe(process.stderr);
if (process.argv[2] === 'terminate') {
  const keepAlive = setInterval(() => {}, 1000);
  owned.child.stdout.once('data', () => owned.terminate(confirmed => {
    process.stdout.write(`release:${confirmed}\n`);
    clearInterval(keepAlive);
  }));
}
