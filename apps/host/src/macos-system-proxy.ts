import { execFile } from 'node:child_process';

import { createMakerLogger } from '../../desktop/src/main/maker-host/logger-adapter.ts';

const log = createMakerLogger('outbound-proxy');

export const CHROMIUM_RULES_ELECTRON_VERSION = '42.11.16';

const SCUTIL_PATH = '/usr/sbin/scutil';
const SCUTIL_TIMEOUT_MS = 1000;
const SCUTIL_MAX_OUTPUT_BYTES = 64 * 1024;
const SYSTEM_PROXY_SETTINGS_TTL_MS = 5000;

interface ManualProxy {
  pacScheme: 'PROXY' | 'SOCKS5';
  host: string;
  port: number;
  namesUser: boolean;
}

type BypassRule =
  | { kind: 'simple-hostnames' }
  | { kind: 'subtract-implicit' }
  | { kind: 'hostname'; scheme: string; pattern: string; port: number }
  | { kind: 'ip-host'; scheme: string; host: string; port: number }
  | { kind: 'ip-block'; scheme: string; prefix: Uint8Array; bits: number };

interface MacSystemProxySettings {
  pacUrl: boolean;
  autoDiscovery: boolean;
  http: ManualProxy | null;
  https: ManualProxy | null;
  socks: ManualProxy | null;
  bypass: BypassRule[];
}

class SystemProxySettingsError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super(detail);
    this.detail = detail;
  }
}

export function macSystemProxyFailureDetail(error: unknown): string | undefined {
  return error instanceof SystemProxySettingsError ? error.detail : undefined;
}

type ScValue = string | ScValue[] | Map<string, ScValue>;

function parseScPrint(text: string): Map<string, ScValue> | null {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
  if (lines.length === 1 && lines[0] === 'No proxy configuration available') return null;
  const unreadable = (lineNumber: number) =>
    new SystemProxySettingsError(`unrecognised scutil --proxy output (line ${lineNumber})`);
  if (lines[0] !== '<dictionary> {') throw unreadable(1);
  const root = new Map<string, ScValue>();
  const open: Array<Map<string, ScValue> | ScValue[]> = [root];
  for (let index = 1; index < lines.length; index += 1) {
    const container = open.at(-1);
    if (!container) throw unreadable(index + 1);
    const line = lines[index]!;
    if (line === '}') {
      open.pop();
      continue;
    }
    const match = /^(\S+) :(?: (.*))?$/.exec(line);
    if (!match) throw unreadable(index + 1);
    const key = match[1]!;
    const raw = match[2] ?? '';
    const value: ScValue = raw === '<dictionary> {' ? new Map() : raw === '<array> {' ? [] : raw;
    if (container instanceof Map) {
      if (container.has(key)) throw unreadable(index + 1);
      container.set(key, value);
    } else {
      if (key !== String(container.length)) throw unreadable(index + 1);
      container.push(value);
    }
    if (typeof value !== 'string') open.push(value);
  }
  if (open.length !== 0) throw unreadable(lines.length);
  return root;
}

function trimAscii(value: string): string {
  return value.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, '');
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, c => c.toLowerCase());
}

function parseIpLiteral(literal: string): Uint8Array | null {
  if (literal.includes(':')) {
    if (!/^[0-9A-Fa-f:.]+$/.test(literal)) return null;
    try {
      return ipv6Bytes(new URL(`http://[${literal}]/`).hostname.slice(1, -1));
    } catch {
      return null;
    }
  }
  if (!/^[0-9A-Fa-fXx.]+$/.test(literal)) return null;
  let hostname: string;
  try {
    hostname = new URL(`http://${literal}/`).hostname;
  } catch {
    return null;
  }
  const parts = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(hostname);
  return parts ? Uint8Array.from(parts.slice(1).map(Number)) : null;
}

function ipv6Bytes(canonical: string): Uint8Array {
  const [head = '', tail] = canonical.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = tail === undefined
    ? headGroups
    : [...headGroups, ...Array<string>(8 - headGroups.length - tailGroups.length).fill('0'), ...tailGroups];
  const bytes = new Uint8Array(16);
  groups.forEach((group, i) => {
    const value = parseInt(group, 16);
    bytes[i * 2] = value >> 8;
    bytes[i * 2 + 1] = value & 0xff;
  });
  return bytes;
}

function ipHostString(bytes: Uint8Array): string {
  if (bytes.length === 4) return Array.from(bytes).join('.');
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16));
  return new URL(`http://[${groups.join(':')}]/`).hostname;
}

function isIpv4Mapped(bytes: Uint8Array): boolean {
  return bytes.length === 16 && bytes.subarray(0, 10).every(b => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
}

function matchesPrefix(address: Uint8Array, prefix: Uint8Array, bits: number): boolean {
  const mapped = (v4: Uint8Array) => Uint8Array.from([...Array<number>(10).fill(0), 0xff, 0xff, ...v4]);
  if (address.length !== prefix.length) {
    return address.length === 4 ? matchesPrefix(mapped(address), prefix, bits) : matchesPrefix(address, mapped(prefix), 96 + bits);
  }
  for (let bit = 0; bit < bits; bit += 1) {
    const mask = 0x80 >> (bit % 8);
    if ((address[bit >> 3]! & mask) !== (prefix[bit >> 3]! & mask)) return false;
  }
  return true;
}

function parsePort(text: string): number | null {
  if (!/^\d+$/.test(text)) return null;
  const port = Number(text);
  return port <= 0xffff ? port : null;
}

function parseHostAndPort(input: string): { host: string; port: number } | null {
  if (!input || input.includes('@')) return null;
  const closing = input.lastIndexOf(']');
  const terminator = closing !== -1 ? closing : input.startsWith('[') ? input.length : -1;
  const colon = input.lastIndexOf(':');
  let host = input;
  let port = -1;
  if (colon > terminator) {
    host = input.slice(0, colon);
    const portText = input.slice(colon + 1);
    if (!portText) return null;
    const parsed = parsePort(portText);
    if (parsed === null) return null;
    port = parsed;
  }
  if (!host) return null;
  if (host.startsWith('[')) {
    const inner = host.slice(1, -1);
    if (!host.endsWith(']') || !inner.includes(':') || !parseIpLiteral(inner)) return null;
    host = inner;
  }
  return { host, port };
}

function parseBypassRule(rawUntrimmed: string): BypassRule | null {
  const trimmed = trimAscii(rawUntrimmed);
  if (asciiLower(trimmed) === '<local>') return { kind: 'simple-hostnames' };
  if (asciiLower(trimmed) === '<-loopback>') return { kind: 'subtract-implicit' };
  let raw = trimmed;
  let scheme = '';
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd !== -1) {
    scheme = raw.slice(0, schemeEnd);
    raw = raw.slice(schemeEnd + 3);
    if (!scheme) return null;
  }
  if (!raw) return null;
  if (raw.includes('/')) {
    const parts = raw.split('/').map(trimAscii);
    if (parts.length !== 2) return null;
    const prefix = parseIpLiteral(parts[0]!);
    if (!prefix || !/^\d+$/.test(parts[1]!)) return null;
    const bits = Number(parts[1]);
    if (bits > prefix.length * 8) return null;
    return { kind: 'ip-block', scheme, prefix, bits };
  }
  const hostAndPort = parseHostAndPort(raw);
  if (hostAndPort) {
    const ip = parseIpLiteral(hostAndPort.host);
    if (ip) return { kind: 'ip-host', scheme: asciiLower(scheme), host: ipHostString(ip), port: hostAndPort.port === -1 ? 0 : hostAndPort.port };
  }
  let port = -1;
  const colon = raw.lastIndexOf(':');
  if (colon !== -1) {
    const parsed = parsePort(raw.slice(colon + 1));
    if (parsed === null) return null;
    port = parsed;
    raw = raw.slice(0, colon);
  }
  const pattern = raw.startsWith('.') ? `*${raw}` : raw;
  return { kind: 'hostname', scheme: asciiLower(scheme), pattern: asciiLower(pattern), port };
}

function matchPattern(evaluated: string, pattern: string): boolean {
  const text = Array.from(evaluated);
  const pat = Array.from(pattern);
  let p = 0;
  let s = 0;
  do {
    let questionMarks = 0;
    let asterisk = false;
    while (p < pat.length && (pat[p] === '?' || pat[p] === '*')) {
      if (pat[p] === '?') questionMarks += 1;
      else asterisk = true;
      p += 1;
    }
    let maximumDistance = asterisk ? -1 : questionMarks;
    const patternStart = p;
    let stringStart = s;
    let escape = false;
    let found = false;
    for (;;) {
      if (p === pat.length) {
        if (s === text.length) {
          found = true;
          break;
        }
      } else {
        if (!escape && (pat[p] === '*' || pat[p] === '?')) {
          found = true;
          break;
        }
        if (!escape && pat[p] === '\\') {
          escape = true;
          p += 1;
          continue;
        }
        escape = false;
        if (s === text.length) return false;
        if (pat[p] === text[s]) {
          p += 1;
          s += 1;
          continue;
        }
      }
      if (maximumDistance === 0) return false;
      maximumDistance -= 1;
      p = patternStart;
      stringStart += 1;
      s = stringStart;
    }
    if (!found) return false;
  } while (p !== pat.length);
  return true;
}

interface UrlFacts {
  scheme: string;
  host: string;
  hostNoBrackets: string;
  port: number;
  ip: Uint8Array | null;
}

const DEFAULT_PORTS: Record<string, number> = { http: 80, https: 443, ws: 80, wss: 443, ftp: 21 };

function urlFacts(url: URL): UrlFacts {
  const scheme = url.protocol.slice(0, -1);
  const host = url.hostname;
  const hostNoBrackets = host.startsWith('[') ? host.slice(1, -1) : host;
  const ip = host.startsWith('[') ? parseIpLiteral(hostNoBrackets) : /^\d+\.\d+\.\d+\.\d+$/.test(host) ? parseIpLiteral(host) : null;
  return { scheme, host, hostNoBrackets, port: url.port ? Number(url.port) : (DEFAULT_PORTS[scheme] ?? -1), ip };
}

function matchesImplicitRules(url: UrlFacts): boolean {
  if (url.ip) {
    if (url.ip.length === 4 ? url.ip[0] === 127 : url.ip.subarray(0, 15).every(b => b === 0) && url.ip[15] === 1) return true;
  } else {
    const name = url.hostNoBrackets.endsWith('.') ? url.hostNoBrackets.slice(0, -1) : url.hostNoBrackets;
    if (asciiLower(name) === 'localhost' || name.endsWith('.localhost')) return true;
  }
  if (url.host.startsWith('[::ffff') && url.ip && isIpv4Mapped(url.ip) && url.ip[12] === 127) return true;
  if ((url.host.startsWith('169.254.') || url.host.startsWith('[')) && url.ip) {
    if (url.ip.length === 4) return url.ip[0] === 169 && url.ip[1] === 254;
    if (isIpv4Mapped(url.ip)) return url.ip[12] === 169 && url.ip[13] === 254;
    return url.ip[0] === 0xfe && (url.ip[1]! & 0xc0) === 0x80;
  }
  return false;
}

type RuleResult = 'include' | 'exclude' | 'no-match';

function evaluateRule(rule: BypassRule, url: UrlFacts): RuleResult {
  switch (rule.kind) {
    case 'simple-hostnames':
      return !url.host.includes('.') && !url.ip ? 'include' : 'no-match';
    case 'subtract-implicit':
      return matchesImplicitRules(url) ? 'exclude' : 'no-match';
    case 'hostname':
      if (rule.port !== -1 && url.port !== rule.port) return 'no-match';
      if (rule.scheme && url.scheme !== rule.scheme) return 'no-match';
      return matchPattern(url.host, rule.pattern) ? 'include' : 'no-match';
    case 'ip-host':
      if (rule.port !== 0 && url.port !== rule.port) return 'no-match';
      if (rule.scheme && url.scheme !== rule.scheme) return 'no-match';
      return url.host === rule.host ? 'include' : 'no-match';
    case 'ip-block':
      if (!url.ip) return 'no-match';
      if (rule.scheme && url.scheme !== rule.scheme) return 'no-match';
      return matchesPrefix(url.ip, rule.prefix, rule.bits) ? 'include' : 'no-match';
  }
}

function bypasses(rules: readonly BypassRule[], url: UrlFacts): boolean {
  for (let i = rules.length - 1; i >= 0; i -= 1) {
    const result = evaluateRule(rules[i]!, url);
    if (result === 'include') return true;
    if (result === 'exclude') return false;
  }
  return matchesImplicitRules(url);
}

function canonicalProxyHost(value: string): string | null {
  const host = trimAscii(value);
  if (!host) return null;
  const bracketed = !host.startsWith('[') && host.includes(':') ? `[${host}]` : host;
  if (/[\s/\\?#@%]/.test(bracketed)) throw new SystemProxySettingsError('unrecognised proxy host in the system proxy settings');
  try {
    return new URL(`http://${bracketed}/`).hostname || null;
  } catch {
    return null;
  }
}

function parseScutilProxyOutput(text: string): MacSystemProxySettings {
  const dictionary = parseScPrint(text);
  const settings: MacSystemProxySettings = { pacUrl: false, autoDiscovery: false, http: null, https: null, socks: null, bypass: [] };
  if (!dictionary) return settings;
  const number = (key: string): number | undefined => {
    const value = dictionary.get(key);
    return typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : undefined;
  };
  const flag = (key: string) => (number(key) ?? 0) !== 0;
  const stringValue = (key: string): string | undefined => {
    const value = dictionary.get(key);
    return typeof value === 'string' ? value : undefined;
  };
  const manual = (prefix: 'HTTP' | 'HTTPS' | 'SOCKS'): ManualProxy | null => {
    if (!flag(`${prefix}Enable`)) return null;
    const hostValue = stringValue(`${prefix}Proxy`);
    if (hostValue === undefined) return null;
    const pacScheme = prefix === 'SOCKS' ? 'SOCKS5' : 'PROXY';
    const port = number(`${prefix}Port`) ?? (pacScheme === 'SOCKS5' ? 1080 : 80);
    if (port < 1 || port > 0xffff) throw new SystemProxySettingsError(`unexpected ${prefix}Port in the system proxy settings`);
    const host = canonicalProxyHost(hostValue);
    if (host === null) return null;
    const user = dictionary.get(`${prefix}User`);
    return { pacScheme, host, port, namesUser: user !== undefined && !(typeof user === 'string' && trimAscii(user) === '') };
  };
  settings.autoDiscovery = flag('ProxyAutoDiscoveryEnable');
  settings.pacUrl = flag('ProxyAutoConfigEnable') && URL.canParse(trimAscii(stringValue('ProxyAutoConfigURLString') ?? ''));
  settings.http = manual('HTTP');
  settings.https = manual('HTTPS');
  settings.socks = manual('SOCKS');
  const exceptions = dictionary.get('ExceptionsList');
  if (Array.isArray(exceptions)) {
    for (const item of exceptions) {
      if (typeof item !== 'string') continue;
      const rule = parseBypassRule(item);
      if (!rule) continue;
      if (rule.kind !== 'hostname' || !/[,;]/.test(item)) {
        settings.bypass.push(rule);
        continue;
      }
      const scheme = rule.scheme ? `${rule.scheme}://` : '';
      const port = rule.port === -1 ? '' : `:${rule.port}`;
      for (const entry of `${scheme}${rule.pattern}${port}`.split(/[,;]/)) {
        const copiedRule = parseBypassRule(entry);
        if (copiedRule) settings.bypass.push(copiedRule);
      }
    }
  }
  if (flag('ExcludeSimpleHostnames')) settings.bypass.unshift({ kind: 'simple-hostnames' });
  return settings;
}

function systemProxyResultFor(settings: MacSystemProxySettings, upstreamUrl: string): string {
  if (settings.pacUrl) {
    throw new SystemProxySettingsError('the system proxy settings use a proxy auto-config (PAC) URL, and the Chromium proxy helper had no answer');
  }
  const { http, https, socks } = settings;
  if (!http && !https && !socks) return 'DIRECT';
  const url = urlFacts(new URL(upstreamUrl));
  if (bypasses(settings.bypass, url)) return 'DIRECT';
  const proxy = url.scheme === 'http' ? (http ?? socks)
    : url.scheme === 'https' ? (https ?? socks)
      : url.scheme === 'ws' || url.scheme === 'wss' ? (socks ?? https ?? http)
        : socks;
  if (!proxy) return 'DIRECT';
  if (proxy.namesUser) {
    throw new SystemProxySettingsError('the system proxy for this request requires authentication; its password is in the keychain, which the Host does not read');
  }
  return `${proxy.pacScheme} ${proxy.host}:${proxy.port}`;
}

export type ReadSystemProxySettings = () => Promise<string>;

export interface SystemProxySession {
  resolveProxy(url: string): Promise<string>;
}

export function createMacSystemProxySession(readSettings: ReadSystemProxySettings, chromium?: SystemProxySession | null): SystemProxySession & { needsChromium(): Promise<boolean> } {
  let current: { settings: MacSystemProxySettings; expiresAt: number } | null = null;
  let reading: Promise<MacSystemProxySettings> | null = null;
  let reportedAutoDiscovery = false;

  function noteAutoDiscovery(settings: MacSystemProxySettings): void {
    const skipped = settings.autoDiscovery && !settings.pacUrl;
    if (skipped && !reportedAutoDiscovery) {
      log.warn('system proxy auto-discovery (WPAD) is not tried on the Host — using the manual proxy settings', {});
    }
    reportedAutoDiscovery = skipped;
  }

  function settingsNow(): Promise<MacSystemProxySettings> {
    if (current && current.expiresAt > Date.now()) return Promise.resolve(current.settings);
    reading ??= (async () => {
      try {
        const settings = parseScutilProxyOutput(await readSettings());
        current = { settings, expiresAt: Date.now() + SYSTEM_PROXY_SETTINGS_TTL_MS };
        return settings;
      } finally {
        reading = null;
      }
    })();
    return reading;
  }

  return {
    async needsChromium() {
      const settings = await settingsNow();
      return settings.pacUrl || settings.autoDiscovery;
    },
    async resolveProxy(url) {
      const settings = await settingsNow();
      if (chromium && (settings.pacUrl || settings.autoDiscovery)) {
        try {
          return await chromium.resolveProxy(url);
        } catch {
        }
      }
      noteAutoDiscovery(settings);
      return systemProxyResultFor(settings, url);
    },
  };
}

export const readScutilProxyOutput: ReadSystemProxySettings = () => {
  const env = { ...process.env };
  delete env.BYPASS_GLOBAL_PROXY;
  return new Promise((resolve, reject) => {
    execFile(SCUTIL_PATH, ['--proxy'], {
      encoding: 'utf8', env, timeout: SCUTIL_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: SCUTIL_MAX_OUTPUT_BYTES, windowsHide: true,
    }, (error, stdout) => {
      if (error) {
        const code = String((error as NodeJS.ErrnoException).code ?? error.signal ?? '');
        const reason = /^(?:[A-Z][A-Z0-9_]{0,39}|-?\d{1,10})$/.test(code) ? code : 'error';
        reject(new SystemProxySettingsError(`scutil --proxy failed (${reason})`));
        return;
      }
      resolve(stdout);
    });
  });
};
