// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import type { ProviderAccountUsageResult } from '../../shared/providerAccountUsage';
import {
  getDataOwnerGeneration,
  setDataOwnerGeneration,
  __testing as dataOwnerTesting,
} from '../contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '../lib/ownerScopedCache';
import { useProviderAccountUsage } from '../hooks/useProviderAccountUsage';
import { useBranches, useDetectCwd } from '../hooks/useWorktreeQueries';
import {
  invalidatePluginEngineUsage,
  peekPluginEngineUsage,
  readPluginEngineUsage,
} from '../hooks/pluginEngineUsage';
import {
  peekCachedAtBaseScan,
  rememberAtBaseScan,
  type ScanResult,
} from '../lib/atResourceService';

describe('ownerScopedCache', () => {
  afterEach(() => {
    dataOwnerTesting.reset();
  });

  it('isolates entries across data owners and api tokens and evicts oldest entries by LRU', () => {
    const cache = createOwnerScopedLruCache<string, number>(2);
    const tokenA = {};
    const tokenB = {};

    setDataOwnerGeneration('owner-a', 1);
    const ownerA = getDataOwnerGeneration();
    expect(cache.set('k1', 1, ownerA, 100, tokenA)).toBe(true);
    expect(cache.set('k2', 2, ownerA, 101, tokenA)).toBe(true);
    expect(cache.get('k1', ownerA, tokenA)).toBe(1);
    expect(cache.set('k3', 3, ownerA, 102, tokenA)).toBe(true);

    expect(cache.get('k2', ownerA, tokenA)).toBeUndefined();
    expect(cache.get('k1', ownerA, tokenA)).toBe(1);
    expect(cache.get('k3', ownerA, tokenA)).toBe(3);
    expect(cache.get('k1', ownerA, tokenB)).toBeUndefined();

    setDataOwnerGeneration('owner-b', 2);
    const ownerB = getDataOwnerGeneration();
    expect(cache.get('k1', ownerB, tokenA)).toBeUndefined();
    expect(cache.set('stale', 99, ownerA, 103, tokenA)).toBe(false);
  });
});

describe('Desktop UX SWR caches', () => {
  beforeEach(() => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration('user-1', 1);
  });

  afterEach(() => {
    cleanup();
    dataOwnerTesting.reset();
    vi.restoreAllMocks();
  });

  it('hydrates useProviderAccountUsage synchronously on remount and isolates across owner switches', async () => {
    const provider = {
      id: 'deepseek',
      auth: { method: 'apiKey' },
      routing: {
        'claude-code': { upstream: 'https://api.deepseek.com/anthropic' },
      },
    } as ProviderView;
    const ready: ProviderAccountUsageResult = {
      status: 'ready',
      stale: false,
      agent: 'claude-code',
      snapshot: {
        kind: 'deepseek-balance',
        isAvailable: true,
        fetchedAt: 10,
        balances: [
          { currency: 'CNY', totalBalance: '88.50', grantedBalance: '0', toppedUpBalance: '88.50' },
        ],
      },
    };
    let resolveSecond!: (value: ProviderAccountUsageResult) => void;
    const fetchUsage = vi.fn()
      .mockResolvedValueOnce(ready)
      .mockImplementationOnce(() => new Promise<ProviderAccountUsageResult>((resolve) => {
        resolveSecond = resolve;
      }));
    const onProvidersChanged = vi.fn(() => () => {});
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: {
          fetchProviderAccountUsage: fetchUsage,
          onProvidersChanged,
        },
      },
    });

    const first = renderHook(() => useProviderAccountUsage(provider, 'claude-code' as AgentKind));
    await act(async () => {});
    expect(first.result.current.result).toEqual(ready);
    first.unmount();

    const second = renderHook(() => useProviderAccountUsage(provider, 'claude-code' as AgentKind));
    expect(second.result.current.result).toEqual(ready);
    await act(async () => {
      resolveSecond({
        ...ready,
        snapshot: { ...ready.snapshot, fetchedAt: 20 },
      });
    });
    expect(second.result.current.busy).toBe(false);
    expect(second.result.current.result).toMatchObject({ snapshot: { fetchedAt: 20 } });
    second.unmount();

    setDataOwnerGeneration('user-2', 2);
    fetchUsage.mockImplementationOnce(() => new Promise(() => {}));
    const afterSwitch = renderHook(() => useProviderAccountUsage(provider, 'claude-code' as AgentKind));
    expect(afterSwitch.result.current.result).toBeNull();
  });

  it('hydrates useDetectCwd and useBranches synchronously on remount and isolates across devices', async () => {
    const repoResp = {
      gitInstalled: true,
      isGitRepo: true,
      isInsideWorktree: false,
      repoRoot: '/workspace/app',
      currentBranch: 'main',
    };
    const branchesResp = {
      branches: [{ name: 'main', isCurrent: true }],
      current: 'main',
    };
    const worktreeDetectCwd = vi.fn()
      .mockResolvedValueOnce(repoResp)
      .mockImplementationOnce(() => new Promise(() => {}));
    const worktreeListBranches = vi.fn()
      .mockResolvedValueOnce(branchesResp)
      .mockImplementationOnce(() => new Promise(() => {}));
    const invoke = vi.fn().mockImplementation(() => new Promise(() => {}));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        worktreeDetectCwd,
        worktreeListBranches,
        deviceLink: { invoke },
      },
    });

    const cwd1 = renderHook(() => useDetectCwd('/workspace/app', null));
    const br1 = renderHook(() => useBranches('/workspace/app', null));
    await act(async () => {});
    expect(cwd1.result.current.data).toEqual(repoResp);
    expect(br1.result.current.branches).toEqual(branchesResp.branches);
    expect(br1.result.current.current).toBe('main');
    cwd1.unmount();
    br1.unmount();

    const cwd2 = renderHook(() => useDetectCwd('/workspace/app', null));
    const br2 = renderHook(() => useBranches('/workspace/app', null));
    expect(cwd2.result.current.data).toEqual(repoResp);
    expect(cwd2.result.current.loading).toBe(false);
    expect(br2.result.current.branches).toEqual(branchesResp.branches);
    expect(br2.result.current.current).toBe('main');
    expect(br2.result.current.loading).toBe(false);
    cwd2.unmount();
    br2.unmount();

    const remoteCwd = renderHook(() => useDetectCwd('/workspace/app', 'remote-device-1'));
    expect(remoteCwd.result.current.data).toBeNull();
  });

  it('supports synchronous peekPluginEngineUsage and invalidation', async () => {
    const owner = getDataOwnerGeneration();
    const usage = { updatedAt: 100, balances: [{ currency: 'USD', amount: '9.50' }] };
    const getPluginEngineUsage = vi.fn().mockResolvedValue(usage);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: { getPluginEngineUsage },
      },
    });

    expect(peekPluginEngineUsage(owner, null, 'acp-plugin:antigravity:agy')).toBeNull();
    const res = await readPluginEngineUsage(owner, null, 'acp-plugin:antigravity:agy').result;
    expect(res).toEqual(usage);
    expect(peekPluginEngineUsage(owner, null, 'acp-plugin:antigravity:agy')).toEqual(usage);

    invalidatePluginEngineUsage(owner, null, 'acp-plugin:antigravity:agy');
    expect(peekPluginEngineUsage(owner, null, 'acp-plugin:antigravity:agy')).toBeNull();
  });

  it('caches and isolates @ mention base scan snapshots by owner and device', () => {
    const owner1 = getDataOwnerGeneration();
    const scan: ScanResult = {
      success: true,
      items: [{ type: 'file', name: 'README.md', relPath: 'README.md' }],
      truncated: false,
    };
    rememberAtBaseScan('/repo', 'claude-code', undefined, true, scan, owner1);
    expect(peekCachedAtBaseScan('/repo', 'claude-code', undefined, true, owner1)).toEqual(scan);
    expect(peekCachedAtBaseScan('/repo', 'claude-code', 'remote-1', true, owner1)).toBeNull();

    setDataOwnerGeneration('user-2', 2);
    expect(peekCachedAtBaseScan('/repo', 'claude-code', undefined, true)).toBeNull();
  });
});
