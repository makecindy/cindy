import { readFile } from 'node:fs/promises';
import { auditPackages, check, physical } from './package-checks.ts';
import { probeHelper } from './ntfs-helper.ts';

type SignedInputs = {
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
    locks.push({ area, ...await probeHelper(input.roots[area], helper.sha256, input.scratch, input.secondVolume) });
  }
  const status = locks.every(r => r.status === 'passed') ? 'passed' : locks.some(r => r.status === 'failed') ? 'failed' : 'blocked';
  return { status, trust, locks };
}
try {
  const receipt = await main();
  process.stdout.write(JSON.stringify(receipt) + '\n');
  process.exitCode = receipt.status === 'passed' ? 0 : receipt.status === 'blocked' ? 2 : 1;
} catch (err) {
  const reason = err instanceof Error && /^[a-z][a-z0-9-]+$/.test(err.message) ? err.message : 'qualification-error';
  process.stdout.write(JSON.stringify({ status: 'failed', reason }) + '\n');
  process.exitCode = 1;
}
