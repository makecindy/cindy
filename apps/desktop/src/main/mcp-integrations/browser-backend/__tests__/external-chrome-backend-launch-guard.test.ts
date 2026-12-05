// The host write/owner guard must survive the runtime's own async launch
// boundary (reconcile/probe/copied-login snapshot/spawn), not only the checks
// in ExternalChromeBackend.startInRoute. These tests drive the production
// backend + real copied-login wrapper with a controllable fake probe and a
// fake launch boundary that consults the production guard shim: Chrome is never
// started and no real profile or keychain is touched.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type {
  BrowserControlCallOptions,
  BrowserControlRequest,
  BrowserControlResult,
  BrowserProxyRoute,
} from '@cindy/browser-control-runtime';

import { ExternalChromeBackend } from '../external-chrome-backend.js';
import { wrapRuntimeWithRealProfile } from '../../browser-real-profile/launch.js';
import { cleanupRealProfileSnapshots } from '../../browser-real-profile/snapshot.js';

function fakeLogger() {
  return { warn: vi.fn() };
}

function statusOnlyRuntime() {
  return {
    call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
      ok: true,
      action: req.action,
      status: 200,
      data: { running: false },
    })),
  };
}

interface Counts {
  innerStarts: number;
  innerStops: number;
  launches: number;
}

function guardedInner(counts: Counts, onStart?: () => void) {
  let running = false;
  const call = vi.fn(async (
    req: BrowserControlRequest,
    options?: BrowserControlCallOptions,
  ): Promise<BrowserControlResult> => {
    if (req.action === 'status') {
      return { ok: true, action: 'status', status: 200, data: { running } };
    }
    if (req.action === 'stop') {
      counts.innerStops += 1;
      running = false;
      return { ok: true, action: 'stop', status: 200, data: { stopped: true } };
    }
    if (req.action === 'start') {
      counts.innerStarts += 1;
      // Same boundary as the vendored launcher (profile write + spawn), which
      // the desktop runtime re-checks through the host guard.
      options?.assertBeforeStart?.();
      onStart?.();
      running = true;
      counts.launches += 1;
      return { ok: true, action: 'start', status: 200, data: { ok: true } };
    }
    return { ok: true, action: req.action, status: 200, data: {} };
  });
  return { call };
}

function createHarness(counts: Counts, options: { runtimeDir?: string; cleanup?: (runtimeDir: string) => void } = {}) {
  const discard = vi.fn();
  const snapshot = vi.fn(async () => ({
    destDir: '/tmp/unused',
    sourceKind: 'chrome' as const,
    sourceProfile: 'Default',
    filesCopied: [] as string[],
    discard,
  }));
  const applyConfig = vi.fn();
  const cleanup = vi.fn(options.cleanup);
  let resolveProbe: (port: number) => void = () => {};
  const probe = () => new Promise<number>((resolve) => { resolveProbe = resolve; });
  const inner = guardedInner(counts);
  const wrapped = wrapRuntimeWithRealProfile(inner, {
    isolatedCdpPort: 18800,
    isEnabled: () => true,
    getRuntimeDir: () => options.runtimeDir ?? '/tmp/cindy-test-runtime',
    applyConfig,
    resolveSource: () => ({
      kind: 'chrome',
      executablePath: '/fake/chrome',
      userDataDir: '/fake/user-data',
    }),
    snapshot,
    cleanup,
    platform: 'linux',
    pickCdpPort: () => probe(),
    readRememberedCdpPort: () => null,
  });
  const created: BrowserProxyRoute[] = [];
  const backend = new ExternalChromeBackend(statusOnlyRuntime(), fakeLogger(), {
    createRuntime: (route) => {
      created.push(route);
      return wrapped;
    },
    isBrowserGone: vi.fn(async () => true),
    managedUserDataDir: '/managed/browser/Cindy/user-data',
  });
  return {
    backend,
    inner,
    snapshot,
    applyConfig,
    cleanup,
    discard,
    created,
    resolveProbe: (port: number) => resolveProbe(port),
  };
}

function controllableGuard() {
  const state = {
    allow: true,
    error: new Error('PROFILE_HELD'),
    assert: () => {
      if (!state.allow) throw state.error;
    },
  };
  return state;
}

describe('ExternalChromeBackend launch guard', () => {
  it('refuses before the copied-login write when the guard changes during port probing', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const harness = createHarness(counts);
    const guard = controllableGuard();

    const starting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    // The real CDP port probe is pending: revoke the profile hold/owner here.
    await new Promise((resolve) => setTimeout(resolve, 0));
    guard.allow = false;
    harness.resolveProbe(18801);

    await expect(starting).rejects.toBe(guard.error);
    expect(harness.snapshot).not.toHaveBeenCalled();
    expect(counts.innerStarts).toBe(0);
    expect(counts.launches).toBe(0);
    expect(counts.innerStops).toBe(0);
  });

  it('refuses the launch when the guard changes while the copied-login snapshot completes', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const harness = createHarness(counts);
    const guard = controllableGuard();
    harness.snapshot.mockImplementation(async () => {
      // Account switch while login databases are copied: the snapshot started
      // under the old generation, the process must not.
      guard.allow = false;
      return {
        destDir: '/tmp/unused',
        sourceKind: 'chrome' as const,
        sourceProfile: 'Default',
        filesCopied: [] as string[],
        discard: harness.discard,
      };
    });

    const starting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.resolveProbe(18801);

    await expect(starting).rejects.toBe(guard.error);
    expect(harness.snapshot).toHaveBeenCalledTimes(1);
    expect(harness.applyConfig).not.toHaveBeenCalled();
    expect(harness.cleanup).not.toHaveBeenCalled();
    expect(harness.discard).toHaveBeenCalledOnce();
    expect(counts.innerStarts).toBe(0);
    expect(counts.launches).toBe(0);
    expect(counts.innerStops).toBe(0);
  });

  it('rethrows the host error from the runtime launch boundary without stopping the browser', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const harness = createHarness(counts);
    const guard = controllableGuard();
    // The guard passes the port probe and the pre-start check, then the owner
    // generation changes inside the runtime launch itself (the fake boundary
    // re-checks the same guard the vendored launcher consults).
    harness.inner.call.mockImplementation(async (req, options) => {
      if (req.action === 'status') {
        return { ok: true, action: 'status', status: 200, data: { running: false } };
      }
      if (req.action === 'start') {
        counts.innerStarts += 1;
        guard.allow = false;
        options?.assertBeforeStart?.();
        counts.launches += 1;
        return { ok: true, action: 'start', status: 200, data: { ok: true } };
      }
      return { ok: true, action: req.action, status: 200, data: {} };
    });

    const starting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.resolveProbe(18801);

    await expect(starting).rejects.toBe(guard.error);
    expect(counts.innerStarts).toBe(1);
    expect(counts.launches).toBe(0);
    expect(counts.innerStops).toBe(0);
    expect(harness.discard).toHaveBeenCalledOnce();
    await expect(harness.backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  // 测试价值
  // - 生产入口与可观察结果：ExternalChromeBackend.startInRoute -> wrapRuntimeWithRealProfile
  //   在拷贝登录数据、写入 Cindy-real 配置与 CDP 端口后收到宿主守卫拒绝。用户可观察的
  //   结果是下一次启动仍使用隔离 profile 并重新拷贝，而不是打开没有 cookie/完成标记的
  //   real-profile 目录。
  // - Bug／规则依据：Cursor Bugbot「Refusal leaves real-profile config active」；
  //   docs/dev-rules/browser-use.md（专用浏览器后端）。
  // - 现有覆盖缺口：相邻用例只覆盖拒绝本身与不 stop 浏览器，没有覆盖拒绝发生在
  //   applyConfig({useRealProfile:true}) 之后时的配置回退。
  // - 最小失败输入：守卫在 inner.call(start) 边界拒绝，此时 real 配置与端口已应用。
  // - tier：unit（进程内依赖注入的假探测与假启动边界，无真实 Chrome／profile）。
  it('restores the isolated profile when a refusal lands after the real config was applied', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const harness = createHarness(counts);
    const guard = controllableGuard();
    harness.inner.call.mockImplementation(async (req, options) => {
      if (req.action === 'status') {
        return { ok: true, action: 'status', status: 200, data: { running: false } };
      }
      if (req.action === 'start') {
        counts.innerStarts += 1;
        // Owner generation changes inside the launch boundary: the copied-login
        // snapshot and Cindy-real config are already live at this point.
        if (counts.innerStarts === 1) guard.allow = false;
        options?.assertBeforeStart?.();
        counts.launches += 1;
        return { ok: true, action: 'start', status: 200, data: { ok: true } };
      }
      return { ok: true, action: req.action, status: 200, data: {} };
    });

    const starting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.resolveProbe(18801);

    await expect(starting).rejects.toBe(guard.error);
    expect(harness.discard).toHaveBeenCalledOnce();
    // Only the identity-controlled withdraw runs; the directory itself is never
    // removed recursively, so a snapshot published by a successor survives.
    expect(harness.cleanup).not.toHaveBeenCalled();
    expect(harness.applyConfig).toHaveBeenLastCalledWith({ useRealProfile: false, cdpPort: 18800 });
    expect(counts.launches).toBe(0);
    expect(counts.innerStops).toBe(0);

    // A later launch must re-copy logins instead of reusing the deleted profile.
    guard.allow = true;
    const restarting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.resolveProbe(18802);

    await expect(restarting).resolves.toMatchObject({ ok: true, action: 'start' });
    expect(harness.snapshot).toHaveBeenCalledTimes(2);
    expect(harness.applyConfig.mock.calls).toEqual([
      [{ useRealProfile: true, executablePath: '/fake/chrome', cdpPort: 18801 }],
      [{ useRealProfile: false, cdpPort: 18800 }],
      [{ useRealProfile: true, executablePath: '/fake/chrome', cdpPort: 18802 }],
    ]);
    expect(counts.launches).toBe(1);
  });

  // 测试价值
  // - 生产入口与可观察结果：看守拒绝恰发生在可能要换写者的边界；撤回只能走本次快照的
  //   身份受控 discard。用户可观察的结果是后继写者发布的 Cindy-real 快照与完成标记仍在，
  //   而本次启动收到的是宿主原错误。
  // - Bug／规则依据：Cursor Bugbot「Refusal leaves real-profile config active」的返修评审
  //   （整目录清理绕开 captureSnapshotCleanup 的身份保护）；docs/dev-rules/browser-use.md。
  // - 现有覆盖缺口：上一版用例把 cleanup(runtimeDir) 被调用当成通过条件，恰好证明它会
  //   递归删除固定 Cindy-real 目录、不区分后继快照。
  // - 最小失败输入：real 配置已应用后守卫拒绝，且 runtimeDir 里已有后继快照文件。
  // - tier：unit（临时目录、注入的假探测与假启动边界，无真实 Chrome／profile）。
  it('keeps a successor snapshot when a refusal lands after the real config was applied', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-profile-refusal-'));
    try {
      // A successor published its own snapshot after ours; only the identity-
      // controlled discard may decide what of ours is safe to remove. The
      // production cleanup really deletes the fixed Cindy-real tree, so the
      // assertion below is the file outcome a user would lose.
      const successorMarker = path.join(
        runtimeDir, 'browser', 'Cindy-real', 'user-data', '.cindy-real-profile-complete',
      );
      fs.mkdirSync(path.dirname(successorMarker), { recursive: true });
      fs.writeFileSync(successorMarker, '{}', 'utf8');
      const harness = createHarness(counts, { runtimeDir, cleanup: cleanupRealProfileSnapshots });
      const guard = controllableGuard();
      harness.inner.call.mockImplementation(async (req, options) => {
        if (req.action === 'status') {
          return { ok: true, action: 'status', status: 200, data: { running: false } };
        }
        if (req.action === 'start') {
          counts.innerStarts += 1;
          guard.allow = false;
          options?.assertBeforeStart?.();
          counts.launches += 1;
          return { ok: true, action: 'start', status: 200, data: { ok: true } };
        }
        return { ok: true, action: req.action, status: 200, data: {} };
      });

      const starting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
      await new Promise((resolve) => setTimeout(resolve, 0));
      harness.resolveProbe(18801);

      await expect(starting).rejects.toBe(guard.error);
      expect(fs.existsSync(successorMarker)).toBe(true);
      expect(fs.readdirSync(path.dirname(successorMarker))).toEqual(['.cindy-real-profile-complete']);
      expect(harness.cleanup).not.toHaveBeenCalled();
      expect(harness.discard).toHaveBeenCalledOnce();
      expect(harness.applyConfig).toHaveBeenLastCalledWith({ useRealProfile: false, cdpPort: 18800 });
      expect(counts.launches).toBe(0);
      expect(counts.innerStops).toBe(0);
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it('launches normally when the guard stays valid', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const harness = createHarness(counts);
    const guard = controllableGuard();
    const startOptions: Array<BrowserControlCallOptions | undefined> = [];
    harness.inner.call.mockImplementation(async (req, options) => {
      startOptions.push(options);
      if (req.action === 'status') {
        return { ok: true, action: 'status', status: 200, data: { running: false } };
      }
      counts.innerStarts += 1;
      options?.assertBeforeStart?.();
      counts.launches += 1;
      return { ok: true, action: 'start', status: 200, data: { ok: true } };
    });

    const starting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.resolveProbe(18801);

    await expect(starting).resolves.toMatchObject({ ok: true, action: 'start' });
    expect(harness.snapshot).toHaveBeenCalledTimes(1);
    expect(counts.launches).toBe(1);
    // The same guard is threaded into the runtime start call.
    expect(startOptions.some((options) => options?.assertBeforeStart !== undefined)).toBe(true);
  });
});
