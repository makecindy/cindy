import assert from 'node:assert/strict';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

// Shared by preflight and startup: a receipt authorizes only its actual package
// and dedicated profile. Never repair stale receipts by replacing their hashes.
export async function readAccountProfile(ctx) {
  assert(ctx.candidateBuild, 'Verified candidate required for account-profile');
  if (ctx['account-profile'] === 'fresh') {
    assert(process.env.LOCALAPPDATA, 'LOCALAPPDATA required for fresh account profile');
    assert(ctx['sso-org'] && ctx['sso-flow'] === 'unattended',
      'Fresh SSO requires an explicitly authorized unattended SSO identity and organization');
    return null;
  }
  assert(ctx['account-profile'], 'Dedicated account-profile receipt required');
  const file = path.resolve(ctx['account-profile']);
  const receipt = JSON.parse(await readFile(file, 'utf8'));
  assert(/^[a-f0-9-]{36}$/.test(receipt.id) && path.basename(file) === receipt.id + '-launch.json',
    'Expected a dedicated candidate launch receipt');
  assert(receipt.mode === 'open' && receipt.exeSha256 === ctx.candidateBuild.exeSha256 &&
    receipt.asarSha256 === ctx.candidateBuild.asarSha256,
    'Account candidate differs from dedicated profile');
  const legacy = path.resolve(path.dirname(file), '../work', receipt.id);
  const home = await realpath(receipt.accountHome ?? legacy);
  const dedicated = process.env.LOCALAPPDATA &&
    path.join(process.env.LOCALAPPDATA, 'CindyPerformance', 'account-profiles');
  assert((dedicated && path.relative(dedicated, path.dirname(home)) === '') ||
    path.relative(legacy, home) === '', 'Expected a dedicated benchmark account directory');
  assert((await stat(path.join(home, 'profile'))).isDirectory(), 'Account profile directory missing');
  return home;
}
