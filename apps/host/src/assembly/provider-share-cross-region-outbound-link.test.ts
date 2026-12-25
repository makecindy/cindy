import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { createHostCrossRegionShareGuestOutboundLink } from './provider-share-cross-region-outbound-link.ts';

test('cross-region guest outbound link stays dormant with zero production importers and no IPC registration', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  const scanRoots = [
    path.join(repoRoot, 'apps/host/src'),
    path.join(repoRoot, 'apps/desktop/src'),
    path.join(repoRoot, 'packages'),
  ];
  const offenders: string[] = [];
  const pattern = /provider-share-cross-region-outbound-link|providerShareCrossRegionOutboundLinkCore|createHostCrossRegionShareGuestOutboundLink|createCrossRegionShareGuestOutboundLink/;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        const rel = path.relative(repoRoot, full).replaceAll('\\', '/');
        if (rel === 'apps/host/src/assembly/provider-share-cross-region-outbound-link.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareCrossRegionOutboundLinkCore.ts') continue;
        if (pattern.test(fs.readFileSync(full, 'utf8'))) offenders.push(rel);
      }
    }
  };
  for (const root of scanRoots) walk(root);
  assert.deepEqual(offenders, []);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
  assert.equal(typeof createHostCrossRegionShareGuestOutboundLink, 'function');
});
