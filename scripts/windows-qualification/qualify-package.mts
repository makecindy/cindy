import { readFile } from 'node:fs/promises';
import { auditPackages, check, physical } from './package-checks.ts';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { probeHelper, type WindowsTarget } from './ntfs-helper.ts';

type SignedInputs = {
  target: WindowsTarget;
  roots: NonNullable<Parameters<typeof auditPackages>[0]>;
  entries: Parameters<typeof auditPackages>[1];
  policy: Parameters<typeof auditPackages>[2];
  sdk: string;
  scratch: string;
  secondVolume?: string;
};
async function main() {
  if (!process.argv[2]) return { status: 'blocked', reason: 'no-signed-inputs' };
  const input: SignedInputs = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const trust = await auditPackages(input.roots, input.entries, input.policy, input.sdk);
  if (trust.status !== 'passed') return trust;
  const locks = [];
  check(await physical(input.roots.installed) !== await physical(input.roots.host), 'distinct-packages-required');
  for (const area of ['installed', 'host'] as const) {
    const helper = trust.receipts.find(e => e.area === area && e.role === 'helper' &&
      e.path === 'resources/tools/windows-atomic-rename/cindy-windows-atomic-rename.exe');
    check(helper, 'packaged-helper-missing');
    locks.push({ area, ...await probeHelper(input.roots[area], helper.sha256, input.target, input.scratch, input.secondVolume) });
  }
  const status = locks.every(r => r.status === 'passed') ? 'passed' : locks.some(r => r.status === 'failed') ? 'failed' : 'blocked';
  return { status, trust, locks };
}
export function qualificationResult<T extends { status: string }>(evidence: T) {
  const credentials = { status: 'blocked', reason: 'candidate-credential-copy-and-backup-not-connected' };
  const refresh = { status: 'blocked', reason: 'candidate-expired-session-refresh-not-connected' };
  const status = evidence.status === 'failed' ? 'failed' : 'blocked';
  return { receipt: { ...evidence, status, credentials, refresh }, exitCode: status === 'blocked' ? 2 : 1 };
}
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const evidence = await main().catch((err: unknown) => ({
    status: 'failed',
    reason: err instanceof Error && /^[a-z][a-z0-9-]+$/.test(err.message) ? err.message : 'qualification-error',
  }));
  const { receipt, exitCode } = qualificationResult(evidence);
  process.stdout.write(JSON.stringify(receipt) + '\n');
  process.exitCode = exitCode;
}
