import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SSH_ACCESS_MAX_HOST_KEYS, isSshAccessHost, type SshAccessAddress } from '@cindy/device-link';

const BANNER_TIMEOUT_MS = 1_500;
const MAX_BANNER_BYTES = 256;
const MAX_CONFIG_BYTES = 256 * 1024;
const HOST_KEY_TYPES = ['ed25519', 'ecdsa', 'rsa'] as const;
const HOST_KEY_LINE = /^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) ([A-Za-z0-9+/]{16,1400}={0,2})(?:\s.*)?$/;
const IPV4_OCTET = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_HEXTET = /^[0-9a-fA-F]{1,4}$/;

export function probeSshBanner(port: number, options: { timeoutMs?: number; host?: string } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    let received = '';
    let settled = false;
    const socket = net.connect({ host: options.host ?? '127.0.0.1', port });
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), options.timeoutMs ?? BANNER_TIMEOUT_MS);
    timer.unref?.();
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      received += chunk;
      if (received.includes('\n') || received.length >= MAX_BANNER_BYTES) finish(/^SSH-\d+\.\d+-/.test(received));
    });
    socket.on('error', () => finish(false));
    socket.on('close', () => finish(/^SSH-\d+\.\d+-/.test(received)));
  });
}

async function readBounded(file: string): Promise<string | null> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

export async function readSshdPort(configFile = '/etc/ssh/sshd_config'): Promise<number> {
  const visited = new Set<string>();
  const scan = async (file: string, depth: number): Promise<number | null> => {
    if (depth > 4 || visited.has(file)) return null;
    visited.add(file);
    const content = await readBounded(file);
    if (content === null) return null;
    for (const raw of content.split('\n')) {
      const line = raw.replace(/#.*/, '').trim();
      const [keyword, value] = line.split(/\s*=\s*|\s+/, 2) as [string, string | undefined];
      const name = keyword?.toLowerCase();
      if (name === 'match') return null;
      if (name === 'port' && value && /^\d{1,5}$/.test(value)) {
        const port = Number(value);
        if (port >= 1 && port <= 65_535) return port;
      }
      if (name === 'include' && value) {
        const pattern = path.isAbsolute(value) ? value : path.join(path.dirname(configFile), value);
        const files = pattern.endsWith('/*.conf')
          ? await fs.readdir(path.dirname(pattern)).then((names) => names.filter((n) => n.endsWith('.conf')).sort()
            .map((n) => path.join(path.dirname(pattern), n)), () => [] as string[])
          : pattern.includes('*') ? [] : [pattern];
        for (const included of files) {
          const port = await scan(included, depth + 1);
          if (port !== null) return port;
        }
      }
    }
    return null;
  };
  return (await scan(configFile, 0)) ?? 22;
}

export async function readSshHostKeys(dir = '/etc/ssh'): Promise<string[]> {
  const keys: string[] = [];
  for (const type of HOST_KEY_TYPES) {
    const content = await readBounded(path.join(dir, `ssh_host_${type}_key.pub`));
    const match = content === null ? null : HOST_KEY_LINE.exec(content.split('\n')[0]!.trim());
    if (match && !keys.includes(`${match[1]} ${match[2]}`)) keys.push(`${match[1]} ${match[2]}`);
    if (keys.length >= SSH_ACCESS_MAX_HOST_KEYS) break;
  }
  return keys;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET.test(part)) return null;
    octets.push(Number(part));
  }
  return octets as [number, number, number, number];
}

function parseIpv6Hextets(host: string): number[] | null {
  if (!host.includes(':') || host.length > 45) return null;
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const leftRaw = halves[0] ? halves[0].split(':') : [];
  const rightRaw = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const embeddedOnRight = halves.length === 2;
  const tail = embeddedOnRight ? rightRaw : leftRaw;
  let embedded: [number, number] | null = null;
  const last = tail.at(-1);
  if (last?.includes('.')) {
    const v4 = parseIpv4Octets(last);
    if (!v4) return null;
    tail.pop();
    embedded = [((v4[0] << 8) | v4[1]) >>> 0, ((v4[2] << 8) | v4[3]) >>> 0];
  }
  const parseGroup = (parts: string[]): number[] | null => {
    const values: number[] = [];
    for (const part of parts) {
      if (!IPV6_HEXTET.test(part)) return null;
      values.push(Number.parseInt(part, 16));
    }
    return values;
  };
  const left = parseGroup(leftRaw);
  const right = parseGroup(rightRaw);
  if (!left || !right) return null;
  if (embedded) (embeddedOnRight ? right : left).push(...embedded);
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing <= 0) return null;
    return [...left, ...Array<number>(missing).fill(0), ...right];
  }
  return left.length === 8 ? left : null;
}

function isBenchmarkIpv4(a: number, b: number): boolean {
  return a === 198 && (b === 18 || b === 19);
}

function isIpv4MappedPrefix(hextets: readonly number[]): boolean {
  return hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0
    && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0xffff;
}

export function isBenchmarkFakeIp(host: string): boolean {
  const v4 = parseIpv4Octets(host);
  if (v4) return isBenchmarkIpv4(v4[0], v4[1]);
  const v6 = parseIpv6Hextets(host);
  if (!v6) return false;
  if (v6[0] === 0x2001 && v6[1] === 0x0002 && v6[2] === 0x0000) return true;
  return isIpv4MappedPrefix(v6) && ((v6[6]! & 0xfffe) === 0xc612);
}

function isNonUnicastIpv4([a, b]: readonly [number, number, number, number]): boolean {
  return a === 0 || a === 127 || (a === 169 && b === 254) || isBenchmarkIpv4(a, b) || a >= 224;
}

function ipv4SortRank([a, b]: readonly [number, number, number, number]): number {
  if (a === 100 && b >= 64 && b <= 127) return 2;
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 1;
  return 0;
}

function isNonUnicastIpv6(hextets: readonly number[]): boolean {
  const allZeroPrefix = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0
    && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0 && hextets[6] === 0;
  if (allZeroPrefix && (hextets[7] === 0 || hextets[7] === 1)) return true;
  return (hextets[0]! & 0xffc0) === 0xfe80 || (hextets[0]! & 0xff00) === 0xff00;
}

export function readLanAddresses(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): SshAccessAddress[] {
  const v4: Array<{ address: SshAccessAddress; rank: number }> = [];
  const v6: SshAccessAddress[] = [];
  for (const rows of Object.values(interfaces)) {
    for (const row of rows ?? []) {
      if (row.internal || !isSshAccessHost(row.address) || isBenchmarkFakeIp(row.address)) continue;
      if (row.family === 'IPv4') {
        const octets = parseIpv4Octets(row.address);
        if (!octets || isNonUnicastIpv4(octets)) continue;
        v4.push({ address: { kind: 'lan', host: row.address }, rank: ipv4SortRank(octets) });
      } else if (row.family === 'IPv6') {
        const hextets = parseIpv6Hextets(row.address);
        if (!hextets || isNonUnicastIpv6(hextets)) continue;
        v6.push({ kind: 'lan', host: row.address });
      }
    }
  }
  v4.sort((a, b) => a.rank - b.rank);
  return [...v4.map(({ address }) => address), ...v6];
}

export function readMdnsName(platform: NodeJS.Platform | string, hostname = os.hostname()): string | null {
  if (platform !== 'darwin') return null;
  const base = hostname.replace(/\.local\.?$/i, '').split('.')[0] ?? '';
  const name = `${base}.local`;
  return base && isSshAccessHost(name) ? name : null;
}
