import { expect, it } from 'vitest';
import { clientAddressOf, trustedProxies } from '../clientAddress.js';

it('attributes a request to the client a trusted proxy appended, never to entries the client wrote', () => {
  const trusted = trustedProxies(['10.0.0.0/8']);
  expect(clientAddressOf('10.1.2.3', '203.0.113.50, 198.51.100.7', trusted)).toBe('198.51.100.7');
  expect(clientAddressOf('::ffff:10.1.2.3', '198.51.100.7', trusted)).toBe('198.51.100.7');
  expect(clientAddressOf('127.0.0.1', '198.51.100.7, 10.0.0.9', trusted)).toBe('198.51.100.7');
  expect(clientAddressOf('203.0.113.9', '198.51.100.7', trusted)).toBe('203.0.113.9');
  expect(clientAddressOf('10.1.2.3', '198.51.100.7', trustedProxies())).toBe('10.1.2.3');
  expect(clientAddressOf('::1', '198.51.100.7', trustedProxies())).toBe('198.51.100.7');
  expect(clientAddressOf('10.1.2.3', 'not-an-ip', trusted)).toBe('10.1.2.3');
  expect(clientAddressOf('10.1.2.3', undefined, trusted)).toBe('10.1.2.3');
});

it('rejects proxy entries that are not an address or a valid CIDR', () => {
  for (const entry of ['alb.example.test', '10.0.0.0/33', '::/129', '10.0.0.0/8/1', '10.0.0.0/x', ''])
    expect(() => trustedProxies([entry]), entry).toThrow('INVALID_TRUSTED_PROXY');
  expect(() => trustedProxies(['192.0.2.7', 'fd00::/8'])).not.toThrow();
});
