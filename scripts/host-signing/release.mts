import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { acceptance, issued } from './embedded.mts';
import { execute } from './common.mts';
import { signMac, signMacPolicy, signMacRelease } from './mac.mts';
import { signWindows, windowsIndex, windowsStop } from './windows.mts';

const [, , command, file] = process.argv;
assert(file && process.argv.length === 4, 'Expected action and configuration file');
const config = JSON.parse(await readFile(file, 'utf8'));
if (command === 'mac') {
  const hash = await signMac(config);
  if (config.desktop) console.log('releasePolicy.json SHA256', hash);
  else console.log(acceptance.notice + '\nacceptance-only.json SHA256', hash);
} else if (command === 'mac-release') console.log(await signMacRelease(config));
else if (command === 'mac-policy') console.log(issued(config.signed).notice + '\nreleasePolicy.json SHA256', await signMacPolicy(config));
else {
  assert(process.platform === 'win32' && process.arch === 'x64' && process.env.SystemRoot);
  const tools = { env: process.env, run: execute, tar: path.join(process.env.SystemRoot, 'System32', 'tar.exe') };
  if (command === 'windows-sign') console.log('host.tar.gz SHA256', await signWindows(config, tools));
  else if (command === 'windows-stop') console.log('producer.json SHA256', await windowsStop(config, tools));
  else if (command === 'windows-index') console.log('index.json SHA256', await windowsIndex(config, tools));
  else assert.fail('Unknown release action');
}
