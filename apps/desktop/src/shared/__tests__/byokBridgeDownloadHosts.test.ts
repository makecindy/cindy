import { expect, it } from 'vitest';
import { validateGhostManifest } from '../ghost';
import { byokAcpBridgeHasExtraPermissions } from '../ghostInstallConsent';
import { validByokDownloadHosts } from '../byokBridgeDownloadHosts';

// Unit: mirror the server's ICANN/public-suffix matrix at the binding permission
// gate. Invalid declarations must not reach silent install.
it('admits only 1–8 distinct concrete ICANN download hosts on BYOK bridges', () => {
  const denied = [
    [], Array.from({ length: 9 }, (_, i) => `sub${i}.example.com`),
    ['downloads.factory.ai', ' DOWNLOADS.FACTORY.AI '],
    ...['*.factory.ai', 'https://factory.ai', 'factory.ai:443', 'factory.ai.', 'bücher.de',
      'localhost', 'thing.local', 'thing.internal', 'thing.corp', 'thing.lan', 'thing.test', 'thing.onion',
      'in-addr.arpa', 'com', 'co.uk', '127.0.0.1', '0x7f.1', '2130706433', '[::1]', '-bad.ai',
      `${'a'.repeat(64)}.ai`].map(host => [host]),
  ];
  for (const hosts of denied) {
    expect(validByokDownloadHosts(hosts), hosts.join(',')).toBe(false);
  }
  expect(validByokDownloadHosts([' DOWNLOADS.FACTORY.AI ', 'xn--bcher-kva.de'])).toBe(true);
  const bridge = (host: string) => validateGhostManifest({
    schemaVersion: 3, id: 'droid', name: 'Factory Droid', version: '0.1.13', minCindyVersion: '0.1.170',
    entry: 'main.js', launch: 'resident', confirm: true, network: { hosts: [host] },
    node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'on-demand', entries: ['engine.cjs'] },
    harnesses: [{ id: 'droid', name: 'Droid', protocol: 'acp', entry: 'engine.cjs', byokModelRelay: { protocol: 'anthropic-messages' } }],
  });
  for (const [host, expected] of [['downloads.factory.ai', false], ['*.factory.ai', true]] as const) {
    const parsed = bridge(host);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(byokAcpBridgeHasExtraPermissions(parsed.manifest)).toBe(expected);
  }
});
