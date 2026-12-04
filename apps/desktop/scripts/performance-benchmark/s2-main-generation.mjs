import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

export function readMainCreatedAt(pid) {
  assert(Number.isSafeInteger(pid) && pid > 0, 'invalid-main-pid');
  const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString("o")`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
  }).trim();
}

export function verifyMainGeneration(receipt, observe = readMainCreatedAt) {
  assert(Number.isSafeInteger(receipt.pid) && receipt.pid > 0, 'invalid-main-pid');
  assert(typeof receipt.created === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/.test(receipt.created),
    'missing-launch-creation-identity');
  assert.equal(observe(receipt.pid), receipt.created, 'main-generation-changed');
  return receipt.created;
}
