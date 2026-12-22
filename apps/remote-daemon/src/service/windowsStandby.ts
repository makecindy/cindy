import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RecoveryGrant } from '../credentials/recovery.js';

const execFileAsync = promisify(execFile);

async function readTask(serviceName: string) {
  if (!['cindy', 'cindycn'].includes(serviceName)) throw new Error('INVALID_STANDBY_SERVICE');
  const script = String.raw`$ErrorActionPreference = 'Stop'
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
try { $task = $folder.GetTask('${serviceName}-remote-daemon') }
catch [System.IO.FileNotFoundException] { 'missing'; exit 0 }
if ($task.Enabled) { 'enabled' } else { 'disabled' }`;
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 5000, maxBuffer: 4096,
  });
  return stdout.trim();
}

export function rememberWindowsStandby(root: string, grant: RecoveryGrant, platform = process.platform) {
  if (platform !== 'win32') return;
  fs.writeFileSync(path.join(root, 'state', 'windows-standby'), grant.id, { mode: 0o600 });
}

export async function windowsStandbyRemoved(root: string, grant: RecoveryGrant, platform = process.platform, query = readTask) {
  if (platform !== 'win32') return false;
  const state = path.join(root, 'state');
  const receipt = path.join(state, 'windows-standby');
  const registered = (fs.existsSync(receipt) && fs.readFileSync(receipt, 'utf8') === grant.id) ||
    fs.existsSync(path.join(state, 'recovery-' + grant.id));
  const status = await query(grant.serviceName);
  if (status === 'missing') return registered;
  if (status === 'disabled') return true;
  if (status === 'enabled') return false;
  throw new Error('UNKNOWN_STANDBY_TASK_STATE');
}
