import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { execute } from './common.mts';
import { signMac } from './mac.mts';
import { signWindows, windowsIndex, windowsStop } from './windows.mts';

const [, , command, file] = process.argv;
assert(file && process.argv.length === 4, 'Expected action and configuration file');
const config = JSON.parse(await readFile(file, 'utf8'));
if (command === 'mac') console.log('releasePolicy.json SHA256', await signMac(config));
else {
  assert(process.platform === 'win32' && process.arch === 'x64' && process.env.SystemRoot);
  const tools = { env: process.env, run: execute, tar: path.join(process.env.SystemRoot, 'System32', 'tar.exe') };
  if (command === 'windows-sign') console.log('host.tar.gz SHA256', await signWindows(config, tools));
  else if (command === 'windows-stop') console.log('producer.json SHA256', await windowsStop(config, tools));
  else if (command === 'windows-index') console.log('index.json SHA256', await windowsIndex(config, tools));
  else assert.fail('Unknown release action');
}
