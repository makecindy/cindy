import assert from 'node:assert/strict';
import { packageFile } from './launchagent-plist.mts';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function diagnostic(record: Record<string, unknown>) {
  const enums = { status: ['passed', 'blocked', 'failed'], stage: ['structure', 'signature', 'notarization', 'credentials', 'service'],
    region: ['cn', 'global'], arch: ['arm64', 'x64'], auth: ['adopted', 'unavailable', 'relogin', 'deferred'],
    reason: ['missing-evidence', 'environment', 'mismatch', 'invalid', 'denied'] };
  const result: Record<string, unknown> = {};
  for (const [key, allowed] of Object.entries(enums)) if (typeof record[key] === 'string' && allowed.includes(record[key])) result[key] = record[key];
  for (const key of ['ownerMatches', 'endpointPresent']) if (typeof record[key] === 'boolean') result[key] = record[key];
  for (const key of ['writers', 'pid', 'elapsedMs', 'exitCode']) if (Number.isSafeInteger(record[key])) result[key] = record[key];
  for (const [key, length] of [['commit', 40], ['artifactSha256', 64]] as const) {
    if (typeof record[key] === 'string' && new RegExp('^[a-f0-9]{' + length + '}$').test(record[key])) result[key] = record[key];
  }
  return result;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [, , command, option, directory] = process.argv;
    assert(command === 'inspect' && option === '--run-dir' && directory);
    for (const file of ['candidate.json', 'status-before.json', 'status-after.json']) {
      console.log(JSON.stringify({ file, ...diagnostic(JSON.parse(readFileSync(packageFile(directory, file), 'utf8'))) }));
    }
  }
  catch { console.error('Invalid diagnostic record'); process.exitCode = 5; }
}
