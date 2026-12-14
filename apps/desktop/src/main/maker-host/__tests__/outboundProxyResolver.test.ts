import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({
  ready: true,
  userDataDir: '',
  resolveProxy: vi.fn<(url: string) => Promise<string>>(async () => 'DIRECT'),
}));

const loggerState = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../logger-adapter.js', () => ({
  createMakerLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: loggerState.info,
    warn: loggerState.warn,
    error: vi.fn(),
    child: vi.fn(),
    isDebugEnabled: () => false,
  }),
}));

vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    app: Object.assign(Object.create(actual.app as object), {
      isReady: () => electronState.ready,
      getPath: (name: string) => (name === 'userData' && electronState.userDataDir
        ? electronState.userDataDir
        : (actual.app as { getPath(n: string): string }).getPath(name)),
    }),
    session: {
      defaultSession: {
        resolveProxy: (url: string) => electronState.resolveProxy(url),
      },
    },
  };
});

import {
  getOutboundPathSnapshotFor,
  invalidateDesktopOutboundProxyCache,
  parseChromiumProxyResult,
  resetOutboundProxyResolverStateForTest,
  resolveDesktopOutboundProxy,
} from '../outbound-proxy-resolver.js';
import {
  readOutboundProxyBypassSettings,
  resetOutboundProxyBypassSettings,
  writeOutboundProxyBypassDomains,
} from '../outbound-proxy-bypass-store.js';
import {
  MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH,
  normalizeOutboundProxyBypassDomains,
  parseOutboundProxyBypassDomainsInput,
} from '../outboundProxyBypassSettingsCore.js';

const snapshotFor = (origin: string) => getOutboundPathSnapshotFor([origin]);

const PROXY_ENV_KEYS = [
  'HTTPS_PROXY', 'https_proxy',
  'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy',
  'NO_PROXY', 'no_proxy',
  'CINDY_CLI_PROXY_BRIDGE_URL',
] as const;

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  electronState.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-proxy-bypass-'));
  for (const key of PROXY_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  electronState.ready = true;
  electronState.resolveProxy.mockReset();
  electronState.resolveProxy.mockResolvedValue('DIRECT');
  loggerState.info.mockClear();
  loggerState.warn.mockClear();
  resetOutboundProxyResolverStateForTest();
});

afterEach(() => {
  if (electronState.userDataDir) {
    fs.rmSync(electronState.userDataDir, { recursive: true, force: true });
    electronState.userDataDir = '';
  }
  for (const key of PROXY_ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('parseChromiumProxyResult', () => {
  const urlOf = (result: string) => parseChromiumProxyResult(result).url;

  it('parses PROXY entries into http urls', () => {
    expect(urlOf('PROXY 127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
  });

  it('returns null for DIRECT', () => {
    expect(urlOf('DIRECT')).toBe(null);
  });

  it('uses SOCKS5 when it is the only usable candidate', () => {
    expect(urlOf('SOCKS5 127.0.0.1:7891')).toBe('socks5://127.0.0.1:7891');
    expect(urlOf('SOCKS5 127.0.0.1:7891; DIRECT')).toBe('socks5://127.0.0.1:7891');
    expect(urlOf('HTTPS secure.proxy:443; SOCKS5 127.0.0.1:7891'))
      .toBe('socks5://127.0.0.1:7891');
  });

  it('prefers PROXY over SOCKS5 in a mixed chain (resolver cannot express PAC fallback)', () => {
    expect(urlOf('SOCKS5 127.0.0.1:7891; PROXY 127.0.0.1:7890; DIRECT'))
      .toBe('http://127.0.0.1:7890');
    expect(urlOf('PROXY 127.0.0.1:7890; SOCKS5 127.0.0.1:7891'))
      .toBe('http://127.0.0.1:7890');
  });

  it('stops at DIRECT and skips unsupported HTTPS/SOCKS(v4) entries', () => {
    expect(urlOf('HTTPS secure.proxy:443; DIRECT')).toBe(null);
    expect(urlOf('DIRECT; PROXY 127.0.0.1:7890')).toBe(null);
    expect(urlOf('DIRECT; SOCKS5 127.0.0.1:7891')).toBe(null);
    expect(urlOf('SOCKS 127.0.0.1:1080')).toBe(null);
    expect(urlOf('SOCKS 127.0.0.1:1080; PROXY 127.0.0.1:7890'))
      .toBe('http://127.0.0.1:7890');
  });

  it('reports whether a configured-but-unusable entry was skipped', () => {
    expect(parseChromiumProxyResult('HTTPS corporate.proxy:443; DIRECT')).toEqual({
      url: null,
      skippedUnsupported: true,
    });
    expect(parseChromiumProxyResult('SOCKS legacy.proxy:1080')).toEqual({
      url: null,
      skippedUnsupported: true,
    });
    expect(parseChromiumProxyResult('DIRECT')).toEqual({ url: null, skippedUnsupported: false });
    expect(parseChromiumProxyResult('')).toEqual({ url: null, skippedUnsupported: false });
    expect(parseChromiumProxyResult('HTTPS secure.proxy:443; PROXY 127.0.0.1:7890')).toEqual({
      url: 'http://127.0.0.1:7890',
      skippedUnsupported: true,
    });
    expect(parseChromiumProxyResult('DIRECT; HTTPS secure.proxy:443')).toEqual({
      url: null,
      skippedUnsupported: false,
    });
  });

  it('tolerates malformed input', () => {
    expect(urlOf('')).toBe(null);
    expect(urlOf(';;')).toBe(null);
    expect(urlOf('PROXY')).toBe(null);
  });
});

describe('resolveDesktopOutboundProxy', () => {
  it('prefers proxy env vars and does not consult the system proxy', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:6152';
    await expect(resolveDesktopOutboundProxy('https://chatgpt.com:443')).resolves.toBe('http://127.0.0.1:6152');
    expect(electronState.resolveProxy).not.toHaveBeenCalled();
  });

  it('returns credentialed env proxy verbatim but only logs the redacted form', async () => {
    process.env.HTTPS_PROXY = 'http://user:sekret@127.0.0.1:6152';
    await expect(resolveDesktopOutboundProxy('https://chatgpt.com:443')).resolves.toBe('http://user:sekret@127.0.0.1:6152');
    const logged = JSON.stringify([...loggerState.info.mock.calls, ...loggerState.warn.mock.calls]);
    expect(logged).not.toContain('sekret');
    expect(logged).toContain('http://127.0.0.1:6152');
  });

  it('treats env NO_PROXY hits as direct without falling back to the system proxy', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:6152';
    process.env.NO_PROXY = 'chatgpt.com';
    electronState.resolveProxy.mockResolvedValue('PROXY 127.0.0.1:7890');
    await expect(resolveDesktopOutboundProxy('https://chatgpt.com:443')).resolves.toBe(null);
    expect(electronState.resolveProxy).not.toHaveBeenCalled();
  });

  it('falls back to the system proxy when no proxy env is set', async () => {
    electronState.resolveProxy.mockResolvedValue('PROXY 127.0.0.1:7890; DIRECT');
    await expect(resolveDesktopOutboundProxy('https://chatgpt.com:443')).resolves.toBe('http://127.0.0.1:7890');
    expect(electronState.resolveProxy).toHaveBeenCalledWith('https://chatgpt.com:443');
  });

  it('caches system proxy resolutions per upstream origin', async () => {
    electronState.resolveProxy.mockResolvedValue('PROXY 127.0.0.1:7890');
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    expect(electronState.resolveProxy).toHaveBeenCalledTimes(1);
    await resolveDesktopOutboundProxy('https://api.x.ai:443');
    expect(electronState.resolveProxy).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent system proxy lookups for the same upstream URL', async () => {
    let resolvePending!: (value: string) => void;
    electronState.resolveProxy.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolvePending = resolve; }),
    );

    const calls = Promise.all([
      resolveDesktopOutboundProxy('https://chatgpt.com:443'),
      resolveDesktopOutboundProxy('https://chatgpt.com:443'),
      resolveDesktopOutboundProxy('https://chatgpt.com:443'),
    ]);
    await vi.waitFor(() => expect(electronState.resolveProxy).toHaveBeenCalledTimes(1));

    resolvePending('PROXY 127.0.0.1:7890');
    await expect(calls).resolves.toEqual([
      'http://127.0.0.1:7890',
      'http://127.0.0.1:7890',
      'http://127.0.0.1:7890',
    ]);
    expect(electronState.resolveProxy).toHaveBeenCalledTimes(1);
  });

  it('does not populate stale cache after reset while a lookup is in flight', async () => {
    let resolveStale!: (value: string) => void;
    electronState.resolveProxy
      .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce('DIRECT');

    const staleCall = resolveDesktopOutboundProxy('https://chatgpt.com:443');
    await vi.waitFor(() => expect(electronState.resolveProxy).toHaveBeenCalledTimes(1));

    resetOutboundProxyResolverStateForTest();
    resolveStale('PROXY 127.0.0.1:7890');
    await expect(staleCall).resolves.toBe('http://127.0.0.1:7890');

    await expect(resolveDesktopOutboundProxy('https://chatgpt.com:443')).resolves.toBe(null);
    expect(electronState.resolveProxy).toHaveBeenCalledTimes(2);
  });

  it('fails open to direct when system resolution throws or app is not ready', async () => {
    electronState.resolveProxy.mockRejectedValue(new Error('boom'));
    await expect(resolveDesktopOutboundProxy('https://chatgpt.com:443')).resolves.toBe(null);

    resetOutboundProxyResolverStateForTest();
    electronState.ready = false;
    electronState.resolveProxy.mockReset();
    await expect(resolveDesktopOutboundProxy('https://chatgpt.com:443')).resolves.toBe(null);
    expect(electronState.resolveProxy).not.toHaveBeenCalled();
  });
});

describe('getOutboundPathSnapshotFor', () => {
  it('is null until a resolution happens', () => {
    expect(snapshotFor('https://chatgpt.com:443')).toBe(null);
  });

  it('keys snapshots by upstream so a shared resolver cannot cross-contaminate', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
    process.env.NO_PROXY = 'chatgpt.com';
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    await resolveDesktopOutboundProxy('https://api.anthropic.com:443');

    expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({ kind: 'direct', source: 'env' });
    expect(snapshotFor('https://api.anthropic.com:443')).toMatchObject({
      kind: 'proxy',
      proxy: 'http://127.0.0.1:7890',
    });
    expect(snapshotFor('https://api.x.ai:443')).toBe(null);
  });

  it('accepts full base URLs and returns the newest among candidate origins', async () => {
    electronState.resolveProxy.mockResolvedValue('PROXY 127.0.0.1:7890');
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    expect(getOutboundPathSnapshotFor(['https://chatgpt.com/backend-api/codex']))
      .toMatchObject({ kind: 'proxy' });

    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      electronState.resolveProxy.mockResolvedValue('DIRECT');
      await resolveDesktopOutboundProxy('https://gateway.example:443');
      const picked = getOutboundPathSnapshotFor([
        'https://chatgpt.com/backend-api/codex',
        'https://gateway.example/v1',
      ]);
      expect(picked).toMatchObject({ kind: 'direct', upstream: 'https://gateway.example' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('records env-sourced proxies with a redacted address', async () => {
    process.env.HTTPS_PROXY = 'http://user:sekret@127.0.0.1:6152';
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    const snap = snapshotFor('https://chatgpt.com:443');
    expect(snap).toMatchObject({
      source: 'env',
      kind: 'proxy',
      proxy: 'http://127.0.0.1:6152',
      upstream: 'https://chatgpt.com',
    });
    expect(JSON.stringify(snap)).not.toContain('sekret');
  });

  it('records a confirmed direct path when the system proxy reports DIRECT', async () => {
    electronState.resolveProxy.mockResolvedValue('DIRECT');
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({
      source: 'system',
      kind: 'direct',
    });
    expect(snapshotFor('https://chatgpt.com:443')?.reason).toBeUndefined();
  });

  it('distinguishes an unresolved path from a confirmed direct one', async () => {
    electronState.resolveProxy.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const pending = resolveDesktopOutboundProxy('https://chatgpt.com:443');
      await vi.advanceTimersByTimeAsync(2100);
      await expect(pending).resolves.toBe(null);
    } finally {
      vi.useRealTimers();
    }
    expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({
      source: 'system',
      kind: 'unknown',
      reason: 'resolve_timeout',
    });

    resetOutboundProxyResolverStateForTest();
    electronState.resolveProxy.mockReset();
    electronState.resolveProxy.mockRejectedValue(new Error('boom'));
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({
      kind: 'unknown',
      reason: 'resolve_failed',
    });

    resetOutboundProxyResolverStateForTest();
    electronState.ready = false;
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({
      kind: 'unknown',
      reason: 'app_not_ready',
    });
  });

  it('re-resolves a failed lookup on the short TTL, not the 30s success TTL', async () => {
    vi.useFakeTimers();
    try {
      electronState.resolveProxy.mockRejectedValue(new Error('boom'));
      await resolveDesktopOutboundProxy('https://chatgpt.com:443');
      expect(electronState.resolveProxy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_000);
      await resolveDesktopOutboundProxy('https://chatgpt.com:443');
      expect(electronState.resolveProxy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_000);
      electronState.resolveProxy.mockResolvedValue('PROXY 127.0.0.1:7890');
      await expect(resolveDesktopOutboundProxy('https://chatgpt.com:443')).resolves.toBe('http://127.0.0.1:7890');
      expect(electronState.resolveProxy).toHaveBeenCalledTimes(2);
      expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({ kind: 'proxy' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps per-path PAC verdicts apart instead of collapsing them to the origin', async () => {
    electronState.resolveProxy.mockImplementation(async (url: string) =>
      url.includes('/v1/chat/completions') ? 'PROXY 127.0.0.1:7890' : 'DIRECT');

    await resolveDesktopOutboundProxy('https://api.moonshot.cn/v1/chat/completions');
    await resolveDesktopOutboundProxy('https://api.moonshot.cn/v1/responses');

    expect(snapshotFor('https://api.moonshot.cn/v1')).toBe(null);
  });

  it('still reports when every path under the origin agrees', async () => {
    electronState.resolveProxy.mockResolvedValue('PROXY 127.0.0.1:7890');
    await resolveDesktopOutboundProxy('https://api.moonshot.cn/v1/chat/completions');
    await resolveDesktopOutboundProxy('https://api.moonshot.cn/v1/responses');

    expect(snapshotFor('https://api.moonshot.cn/v1')).toMatchObject({
      kind: 'proxy',
      proxy: 'http://127.0.0.1:7890',
      upstream: 'https://api.moonshot.cn',
    });
  });

  it('does not claim a proxy path for env values the forwarding layer rejects', async () => {
    for (const bad of ['https://corporate.proxy:443', 'socks4://legacy.proxy:1080']) {
      resetOutboundProxyResolverStateForTest();
      process.env.HTTPS_PROXY = bad;
      await resolveDesktopOutboundProxy('https://chatgpt.com:443');
      const snap = snapshotFor('https://chatgpt.com:443');
      expect(snap).toMatchObject({ source: 'env', kind: 'unsupported' });
      expect(snap?.proxy).toBeUndefined();
    }

    resetOutboundProxyResolverStateForTest();
    process.env.HTTPS_PROXY = 'socks5://127.0.0.1:7891';
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({
      kind: 'proxy',
      proxy: 'socks5://127.0.0.1:7891',
    });
  });

  it('classifies a configured-but-unusable system proxy as unsupported, not direct', async () => {
    electronState.resolveProxy.mockResolvedValue('HTTPS corporate.proxy:443; DIRECT');
    await expect(resolveDesktopOutboundProxy('https://chatgpt.com:443')).resolves.toBe(null);
    expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({
      source: 'system',
      kind: 'unsupported',
    });

    resetOutboundProxyResolverStateForTest();
    electronState.resolveProxy.mockResolvedValue('DIRECT');
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({ kind: 'direct' });
  });

  it('keeps the unsupported verdict when a cached resolution is reused', async () => {
    electronState.resolveProxy.mockResolvedValue('HTTPS corporate.proxy:443');
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    electronState.resolveProxy.mockClear();
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    expect(electronState.resolveProxy).not.toHaveBeenCalled();
    expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({ kind: 'unsupported' });
  });

  it('keeps the unknown verdict when a cached fallback is reused', async () => {
    electronState.resolveProxy.mockRejectedValue(new Error('boom'));
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    electronState.resolveProxy.mockClear();
    await resolveDesktopOutboundProxy('https://chatgpt.com:443');
    expect(electronState.resolveProxy).not.toHaveBeenCalled();
    expect(snapshotFor('https://chatgpt.com:443')).toMatchObject({
      kind: 'unknown',
      reason: 'resolve_failed',
    });
  });

  it('ignores inherited cli-proxy-bridge env vars and falls back to system proxy resolution', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:54620';
    process.env.https_proxy = 'http://127.0.0.1:54620';
    process.env.CINDY_CLI_PROXY_BRIDGE_URL = 'http://127.0.0.1:54620';
    electronState.resolveProxy.mockResolvedValue('DIRECT');

    await expect(resolveDesktopOutboundProxy('https://api.cindy.app')).resolves.toBe(null);
    expect(electronState.resolveProxy).toHaveBeenCalledWith('https://api.cindy.app');
    expect(snapshotFor('https://api.cindy.app')).toMatchObject({
      source: 'system',
      kind: 'direct',
    });

    resetOutboundProxyResolverStateForTest();
    electronState.resolveProxy.mockClear();
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
    await expect(resolveDesktopOutboundProxy('https://api.cindy.app')).resolves.toBe('http://127.0.0.1:7890');
    expect(electronState.resolveProxy).not.toHaveBeenCalled();
    expect(snapshotFor('https://api.cindy.app')).toMatchObject({
      source: 'env',
      kind: 'proxy',
      proxy: 'http://127.0.0.1:7890',
    });
  });
});

describe('outbound proxy bypass domains', () => {
  it('normalizes delimiters, wildcards, case, and duplicates', () => {
    expect(normalizeOutboundProxyBypassDomains('  ChatGPT.com\n*.openai.com; chatgpt.com,  .ANTHROPIC.com  ')).toBe(
      'chatgpt.com, .openai.com, .anthropic.com',
    );
    expect(normalizeOutboundProxyBypassDomains(' * , chatgpt.com ')).toBe('*, chatgpt.com');
    expect(normalizeOutboundProxyBypassDomains('   ,\n;  ')).toBe('');
  });

  it('bypasses system proxy for matching hosts without calling resolveProxy while proxying other hosts', async () => {
    electronState.resolveProxy.mockResolvedValue('PROXY 127.0.0.1:7897');
    writeOutboundProxyBypassDomains('chatgpt.com, *.openai.com');

    await expect(resolveDesktopOutboundProxy('https://chatgpt.com/backend-api/codex')).resolves.toBe(null);
    await expect(resolveDesktopOutboundProxy('https://api.openai.com/v1/responses')).resolves.toBe(null);
    expect(electronState.resolveProxy).not.toHaveBeenCalled();
    expect(snapshotFor('https://chatgpt.com/backend-api/codex')).toMatchObject({
      source: 'system',
      kind: 'direct',
      upstream: 'https://chatgpt.com',
    });

    await expect(resolveDesktopOutboundProxy('https://hotfix.cindy.app/updates')).resolves.toBe('http://127.0.0.1:7897');
    expect(electronState.resolveProxy).toHaveBeenCalledTimes(1);
    expect(electronState.resolveProxy).toHaveBeenCalledWith('https://hotfix.cindy.app/updates');
  });

  it('preserves proxy env var precedence over user bypass domains', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
    writeOutboundProxyBypassDomains('chatgpt.com');

    await expect(resolveDesktopOutboundProxy('https://chatgpt.com/backend-api/codex')).resolves.toBe('http://127.0.0.1:7890');
    expect(electronState.resolveProxy).not.toHaveBeenCalled();
    expect(snapshotFor('https://chatgpt.com/backend-api/codex')).toMatchObject({
      source: 'env',
      kind: 'proxy',
      proxy: 'http://127.0.0.1:7890',
    });
  });

  it('applies added and removed bypass rules immediately after cache invalidation', async () => {
    electronState.resolveProxy.mockResolvedValue('PROXY 127.0.0.1:7897');
    const target = 'https://chatgpt.com/backend-api/codex';

    await expect(resolveDesktopOutboundProxy(target)).resolves.toBe('http://127.0.0.1:7897');
    expect(electronState.resolveProxy).toHaveBeenCalledTimes(1);

    writeOutboundProxyBypassDomains('chatgpt.com');
    invalidateDesktopOutboundProxyCache();

    await expect(resolveDesktopOutboundProxy(target)).resolves.toBe(null);
    expect(electronState.resolveProxy).toHaveBeenCalledTimes(1);
    expect(snapshotFor(target)).toMatchObject({ source: 'system', kind: 'direct' });

    resetOutboundProxyBypassSettings();
    invalidateDesktopOutboundProxyCache();

    await expect(resolveDesktopOutboundProxy(target)).resolves.toBe('http://127.0.0.1:7897');
    expect(electronState.resolveProxy).toHaveBeenCalledTimes(2);
    expect(snapshotFor(target)).toMatchObject({
      source: 'system',
      kind: 'proxy',
      proxy: 'http://127.0.0.1:7897',
    });
  });

  it('prevents an in-flight system proxy lookup from repopulating cache after invalidation', async () => {
    let settleLookup!: (result: string) => void;
    electronState.resolveProxy
      .mockImplementationOnce(() => new Promise<string>((resolve) => { settleLookup = resolve; }))
      .mockResolvedValueOnce('DIRECT');
    const target = 'https://api.example.test/v1';

    const first = resolveDesktopOutboundProxy(target);
    invalidateDesktopOutboundProxyCache();
    settleLookup('PROXY 127.0.0.1:7897');
    await first;

    await expect(resolveDesktopOutboundProxy(target)).resolves.toBe(null);
    expect(electronState.resolveProxy).toHaveBeenCalledTimes(2);
  });

  it('rejects comma-only bypass lists whose canonical normalized form exceeds 4096 chars and never slices mid-domain', () => {
    const expandedOverLimit = Array.from({ length: 400 }, (_, i) => `h${String(i).padStart(3, '0')}.test`).join(',');
    expect(expandedOverLimit.length).toBeLessThanOrEqual(MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH);
    expect(normalizeOutboundProxyBypassDomains(expandedOverLimit).length).toBeGreaterThan(
      MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH,
    );
    expect(parseOutboundProxyBypassDomainsInput(expandedOverLimit)).toBeNull();

    const exactFit = Array.from({ length: 372 }, (_, i) => `h${String(i).padStart(3, '0')}.test`).join(',');
    const parsed = parseOutboundProxyBypassDomainsInput(exactFit);
    expect(parsed).not.toBeNull();
    expect(parsed!.length).toBeLessThanOrEqual(MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH);
    writeOutboundProxyBypassDomains(parsed!);
    expect(readOutboundProxyBypassSettings().domains).toBe(parsed);
    expect(readOutboundProxyBypassSettings().domains.split(', ')).toHaveLength(372);

    fs.writeFileSync(
      path.join(electronState.userDataDir, 'outbound-proxy-bypass-settings.json'),
      JSON.stringify({ domains: expandedOverLimit }),
    );
    const bounded = readOutboundProxyBypassSettings().domains;
    expect(bounded.length).toBeLessThanOrEqual(MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH);
    expect(bounded.split(', ').every((entry) => /^h\d{3}\.test$/.test(entry))).toBe(true);
  });
});
