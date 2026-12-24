import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readCloudPublicIpv4 } from '../cloudComputer.js';
import { isBenchmarkFakeIp, probeSshBanner, readLanAddresses, readMdnsName, readSshHostKeys, readSshdPort } from '../sshdProbe.js';

let root: string;
const servers: net.Server[] = [];
beforeAll(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-sshd-probe-')); });
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await fs.rm(root, { recursive: true, force: true });
});

function listen(onConnection: (socket: net.Socket) => void): Promise<number> {
  const server = net.createServer(onConnection);
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
}

describe('sshd probe', () => {
  it('recognizes an SSH greeting on loopback and nothing else', async () => {
    const ssh = await listen((socket) => socket.end('SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13\r\n'));
    const http = await listen((socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
    const closed = await listen((socket) => socket.destroy());
    expect(await probeSshBanner(ssh)).toBe(true);
    expect(await probeSshBanner(http)).toBe(false);
    expect(await probeSshBanner(closed)).toBe(false);
  });

  it('reads the first Port, following Ubuntu-style includes and Keyword=value, and defaults to 22', async () => {
    await fs.mkdir(path.join(root, 'sshd_config.d'));
    await fs.writeFile(path.join(root, 'sshd_config.d', '10-cindy.conf'), 'PasswordAuthentication no\nPort=2222\n');
    await fs.writeFile(path.join(root, 'sshd_config'), `Include ${path.join(root, 'sshd_config.d')}/*.conf\n# Port 22\nPort 2200\n`);
    expect(await readSshdPort(path.join(root, 'sshd_config'))).toBe(2222);
    await fs.writeFile(path.join(root, 'plain_config'), 'Match User git\n  Port 9999\n');
    expect(await readSshdPort(path.join(root, 'plain_config'))).toBe(22);
    expect(await readSshdPort(path.join(root, 'missing'))).toBe(22);
  });

  it('lists host keys ed25519 first without comments, and only usable LAN addresses', async () => {
    const keys = path.join(root, 'keys');
    await fs.mkdir(keys);
    await fs.writeFile(path.join(keys, 'ssh_host_rsa_key.pub'), 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQDP863DXU2kt root@host\n');
    await fs.writeFile(path.join(keys, 'ssh_host_ed25519_key.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJKEt0idaTeuNCEMu+wXT8G+Y6mBJ+zDXpCTg20sfDgC root@host\n');
    await fs.writeFile(path.join(keys, 'ssh_host_ecdsa_key.pub'), 'not a key\n');
    expect(await readSshHostKeys(keys)).toEqual([
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJKEt0idaTeuNCEMu+wXT8G+Y6mBJ+zDXpCTg20sfDgC',
      'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQDP863DXU2kt',
    ]);
    const row = (address: string, family: 'IPv4' | 'IPv6', internal = false) =>
      ({ address, family, internal, netmask: '', mac: '', cidr: null, ...(family === 'IPv6' ? { scopeid: 0 } : {}) }) as os.NetworkInterfaceInfo;
    expect(readLanAddresses({ lo0: [row('127.0.0.1', 'IPv4', true)], en0: [row('fe80::1', 'IPv6'), row('192.168.1.20', 'IPv4'),
      row('2001:db8::20', 'IPv6'), row('169.254.3.4', 'IPv4')] })).toEqual([
      { kind: 'lan', host: '192.168.1.20' }, { kind: 'lan', host: '2001:db8::20' }]);
    expect(readMdnsName('darwin', 'Dashs-MacBook-Pro.local')).toBe('Dashs-MacBook-Pro.local');
    expect(readMdnsName('linux', 'cloud-host')).toBeNull();
  });
});

describe('benchmark fake IP filtering and LAN address ordering', () => {
  const row = (address: string, family: 'IPv4' | 'IPv6', internal = false) =>
    ({ address, family, internal, netmask: '', mac: '', cidr: null, ...(family === 'IPv6' ? { scopeid: 0 } : {}) }) as os.NetworkInterfaceInfo;

  it('matches RFC 2544 IPv4, IPv4-mapped IPv6, and RFC 5180 IPv6 prefixes accurately', () => {
    for (const host of [
      '198.18.0.0',
      '198.18.0.1',
      '198.19.255.255',
      '::ffff:198.18.0.1',
      '::ffff:198.19.255.255',
      '::ffff:c612:1',
      '0:0:0:0:0:FFFF:c613:ffff',
      '2001:2::',
      '2001:2::1',
      '2001:0002:0000:abcd::1',
      '2001:2:0:ffff::1',
    ]) {
      expect(isBenchmarkFakeIp(host), host).toBe(true);
    }
    for (const host of [
      '198.17.255.255',
      '198.20.0.0',
      '198.51.100.7',
      '192.0.2.1',
      '203.0.113.7',
      '100.64.0.1',
      '::ffff:198.17.255.255',
      '::ffff:198.20.0.0',
      '::ffff:c611:ffff',
      '::ffff:c614:0',
      '::ffff:0:198.18.0.1',
      '::198.18.0.1',
      '2001:2:1::1',
      '2001:3::1',
      '2001:db8::1',
      '1:2:3:4:5:6:7::8',
      '1::2::3',
      '::ffff:198.18.0.1.',
      'example.local',
    ]) {
      expect(isBenchmarkFakeIp(host), host).toBe(false);
    }
  });

  it('drops fake and non-unicast addresses, retains TEST-NET and Tailscale, and sorts IPv4 stably across 3 CIDR tiers', () => {
    const addresses = readLanAddresses({
      lo0: [row('127.0.0.1', 'IPv4', true), row('::1', 'IPv6', true)],
      utun4: [
        row('198.18.0.1', 'IPv4'),
        row('198.19.1.2', 'IPv4'),
        row('100.127.255.254', 'IPv4'),
        row('100.64.0.1', 'IPv4'),
        row('2001:2::1', 'IPv6'),
        row('2001:2:1::1', 'IPv6'),
        row('::ffff:198.18.0.1', 'IPv6'),
        row('::ffff:c612:1', 'IPv6'),
      ],
      en0: [
        row('0.0.0.0', 'IPv4'),
        row('0.1.2.3', 'IPv4'),
        row('127.0.0.2', 'IPv4'),
        row('169.254.3.4', 'IPv4'),
        row('224.0.0.1', 'IPv4'),
        row('239.255.255.250', 'IPv4'),
        row('240.0.0.1', 'IPv4'),
        row('255.255.255.255', 'IPv4'),
        row('::', 'IPv6'),
        row('::1', 'IPv6'),
        row('fe80::1', 'IPv6'),
        row('febf::1', 'IPv6'),
        row('ff02::1', 'IPv6'),
        row('192.168.1.20', 'IPv4'),
        row('10.0.0.5', 'IPv4'),
        row('172.16.0.1', 'IPv4'),
        row('172.31.255.254', 'IPv4'),
        row('172.15.255.255', 'IPv4'),
        row('172.32.0.0', 'IPv4'),
        row('100.63.255.255', 'IPv4'),
        row('100.128.0.0', 'IPv4'),
        row('192.0.2.10', 'IPv4'),
        row('198.51.100.20', 'IPv4'),
        row('203.0.113.30', 'IPv4'),
        row('2001:db8::20', 'IPv6'),
      ],
    });
    expect(addresses).toEqual([
      { kind: 'lan', host: '172.15.255.255' },
      { kind: 'lan', host: '172.32.0.0' },
      { kind: 'lan', host: '100.63.255.255' },
      { kind: 'lan', host: '100.128.0.0' },
      { kind: 'lan', host: '192.0.2.10' },
      { kind: 'lan', host: '198.51.100.20' },
      { kind: 'lan', host: '203.0.113.30' },
      { kind: 'lan', host: '192.168.1.20' },
      { kind: 'lan', host: '10.0.0.5' },
      { kind: 'lan', host: '172.16.0.1' },
      { kind: 'lan', host: '172.31.255.254' },
      { kind: 'lan', host: '100.127.255.254' },
      { kind: 'lan', host: '100.64.0.1' },
      { kind: 'lan', host: '2001:2:1::1' },
      { kind: 'lan', host: '2001:db8::20' },
    ]);
  });
});

describe('cloud guest public IPv4', () => {
  it('accepts only a plain IPv4 answer from the metadata service', async () => {
    const answer = (body: string, status = 200) => async () => new Response(body, { status });
    expect(await readCloudPublicIpv4(answer('203.0.113.7\n'))).toBe('203.0.113.7');
    expect(await readCloudPublicIpv4(answer('<html>not found</html>'))).toBeNull();
    expect(await readCloudPublicIpv4(answer('203.0.113.7', 404))).toBeNull();
    expect(await readCloudPublicIpv4(async () => { throw new Error('ETIMEDOUT'); })).toBeNull();
  });
});
