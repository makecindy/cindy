import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withTransientRemoteRetry, type RemoteRetryOptions } from '@/device-link/remoteRetry';
import {
  createWorktreeProbeRetryTracker,
  initialWorktreeProbeEligibility,
  isWorktreeChannelNotAllowedError,
  isValidWorktreeBranchPreferenceSnapshot,
  resolveWorktreeEligibility,
  shouldAcceptWorktreeBranchListResult,
  worktreeEligibilityFromError,
  type NewSessionWorktreeEligibility,
} from '@/session/newSessionWorktree';

const routeSource = ts.createSourceFile(
  'new.tsx',
  readFileSync(resolve(process.cwd(), 'app/sessions/new.tsx'), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

const transpile = (statement: string): string => ts.transpileModule(statement, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

let detectEffect: ts.CallExpression | undefined;
let pullEffect: ts.CallExpression | undefined;
let resumeEffect: ts.CallExpression | undefined;
function visitEffects(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(routeSource) === 'useEffect') {
    const text = node.getText(routeSource);
    if (text.includes('return maker.worktree.detectCwd(cwd);')) detectEffect = node;
    else if (text.includes('return maker.getNewMakerWorktreeBranchPref(baseRepo);')) pullEffect = node;
    else if (text.includes('worktreeDetectRetry.resume();')) resumeEffect = node;
  }
  ts.forEachChild(node, visitEffects);
}
visitEffects(routeSource);

function findCall(callee: string, marker: string): ts.CallExpression | undefined {
  let found: ts.CallExpression | undefined;
  const visit = (node: ts.Node) => {
    if (!found && ts.isCallExpression(node) && node.expression.getText(routeSource) === callee) {
      if (node.getText(routeSource).includes(marker)) found = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(routeSource);
  return found;
}

const BINDING_NAMES = [
  'useEffect',
  'draft',
  'worktreeDetectSeqRef',
  'selectedDeviceId',
  'worktreeConnectionEpoch',
  'worktreePresenceEpoch',
  'worktreeDetectRetryNonce',
  'worktreeDetectRetry',
  'setWorktreeDetectRetryNonce',
  'deviceLinkStatus',
  'initialWorktreeProbeEligibility',
  'getCachedWorktreeDetectCwd',
  'resolveWorktreeEligibility',
  'worktreeEligibilityRef',
  'setWorktreeProbe',
  'captureWorktreeRepoCacheScope',
  'withTransientRemoteRetry',
  'openLink',
  'maker',
  'putCachedWorktreeDetectCwd',
  'worktreeEligibilityFromError',
  'worktreeBranchPreferencePullSeqRef',
  'worktreeEligibility',
  'branchSelectsWorktreeSource',
  'worktreeBranchSheetOpen',
  'worktreeBranchPreferencePullRetryNonce',
  'worktreeBranchPreferencePullRetry',
  'setWorktreeBranchPreferencePullRetryNonce',
  'worktreeBranchPreferenceSyncKey',
  'worktreeBranchPreferenceKey',
  'worktreeBranchPreferenceAuthorityReadRef',
  'remoteSessionStore',
  'worktreeBranchPreferenceReadyKeyRef',
  'setWorktreeBranchPreferenceReadyKey',
  'setWorktreeBranchPreferenceErrorKey',
  'shouldAcceptWorktreeBranchListResult',
  'worktreeBranchTargetRef',
  'isValidWorktreeBranchPreferenceSnapshot',
  'setWorktreeBranchCompatibilitySelection',
  'worktreeBranchPreferenceTransactionRef',
  'isWorktreeChannelNotAllowedError',
  'worktreeProbeActive',
] as const;
type Bindings = Record<(typeof BINDING_NAMES)[number], unknown>;

const compileEffect = (effect: ts.CallExpression) => {
  const execute = new Function(...BINDING_NAMES, transpile(effect.getText(routeSource))) as (...values: unknown[]) => void;
  return (bindings: Bindings) => {
    execute(...BINDING_NAMES.map((name) => bindings[name]));
  };
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PROBE_GAPS = [1750, 3250, 6250, 12_250, 12_250, 12_250];
const ELIGIBLE: NewSessionWorktreeEligibility = { status: 'eligible', baseRepo: '/work/repo', sourceBranch: 'main' };

type ProbeName = 'detect' | 'pull';

const TRANSIENT_FAILURE = '[REQUEST_TIMEOUT] host still recovering';

type EffectRunner = {
  effect: ts.CallExpression;
  run: (bindings: Bindings) => void;
  probe: ProbeName | null;
};

const EFFECT_RUNNERS: EffectRunner[] = ([
  { effect: detectEffect, run: detectEffect ? compileEffect(detectEffect) : null, probe: 'detect' },
  { effect: pullEffect, run: pullEffect ? compileEffect(pullEffect) : null, probe: 'pull' },
  { effect: resumeEffect, run: resumeEffect ? compileEffect(resumeEffect) : null, probe: null },
] as {
  effect: ts.CallExpression | undefined;
  run: ((bindings: Bindings) => void) | null;
  probe: ProbeName | null;
}[])
  .filter((entry): entry is EffectRunner => entry.effect !== undefined && entry.run !== null)
  .sort((a, b) => a.effect.getStart(routeSource) - b.effect.getStart(routeSource));

type ProbeHostOptions = {
  active?: boolean;
  eligibility?: NewSessionWorktreeEligibility;
  branchSelectsWorktreeSource?: boolean;
  detectCwd?: () => Promise<unknown>;
  branchPreference?: () => Promise<unknown>;
};

function mountProbeEffects(options: ProbeHostOptions = {}) {
  const failing = async () => {
    throw new Error(TRANSIENT_FAILURE);
  };
  const probeStarts: { probe: ProbeName; at: number }[] = [];
  const detectCwd = vi.fn((_cwd: string) => (options.detectCwd ?? failing)());
  const getNewMakerWorktreeBranchPref = vi.fn((_baseRepo: string) => (options.branchPreference ?? failing)());
  const openLink = vi.fn(async () => undefined);
  const probeRetry = (probe: ProbeName) => <T>(operation: () => Promise<T>, retryOptions?: RemoteRetryOptions) => {
    probeStarts.push({ probe, at: Date.now() });
    return withTransientRemoteRetry(operation, retryOptions);
  };
  const host = { active: options.active ?? true, makerId: 0 };
  const makeMaker = () => ({ id: host.makerId, worktree: { detectCwd }, getNewMakerWorktreeBranchPref });
  let maker = makeMaker();

  const worktreeDetectSeqRef = { current: 0 };
  const worktreeBranchPreferencePullSeqRef = { current: 0 };
  const worktreeEligibilityRef = { current: { status: 'probing' } as NewSessionWorktreeEligibility };
  const worktreeBranchPreferenceReadyKeyRef = { current: null as string | null };
  const worktreeBranchPreferenceSyncKeyRef = { current: '' };
  const worktreeBranchPreferenceAuthorityReadRef = {
    current: null as { syncKey: string; ignoredSnapshot: unknown } | null,
  };
  const worktreeBranchPreferenceTransactionRef = {
    current: null as { key: string; status: string; sourceBranch: string } | null,
  };
  const worktreeBranchTargetRef = { current: { deviceId: '', workingDir: '' } };
  let remotePreference: unknown = null;
  const remoteSessionStore = {
    getNewMakerWorktreeBranchPreference: () => remotePreference,
    clearNewMakerWorktreeBranchPreference: vi.fn(() => {
      remotePreference = null;
    }),
    setNewMakerWorktreeBranchPreference: vi.fn((_deviceId: string, snapshot: unknown) => {
      remotePreference = snapshot;
    }),
  };
  const setWorktreeProbe = vi.fn();
  const setWorktreeBranchPreferenceReadyKey = vi.fn();
  const setWorktreeBranchPreferenceErrorKey = vi.fn();
  const setWorktreeBranchCompatibilitySelection = vi.fn();
  let renderQueued = false;
  const scheduleRender = () => {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      render();
    });
  };
  const nonces = { detect: 0, pull: 0 };
  const setWorktreeDetectRetryNonce = vi.fn((update: (value: number) => number) => {
    nonces.detect = update(nonces.detect);
    scheduleRender();
  });
  const setWorktreeBranchPreferencePullRetryNonce = vi.fn((update: (value: number) => number) => {
    nonces.pull = update(nonces.pull);
    scheduleRender();
  });
  const worktreeProbeActiveRef = { current: host.active };
  const worktreeDetectRetry = createWorktreeProbeRetryTracker({
    isActive: () => worktreeProbeActiveRef.current,
    onRetry: () => setWorktreeDetectRetryNonce((value) => value + 1),
  });
  const worktreeBranchPreferencePullRetry = createWorktreeProbeRetryTracker({
    isActive: () => worktreeProbeActiveRef.current,
    shouldRetry: () => worktreeBranchPreferenceReadyKeyRef.current !== worktreeBranchPreferenceSyncKeyRef.current,
    onRetry: () => setWorktreeBranchPreferencePullRetryNonce((value) => value + 1),
  });
  const slots = EFFECT_RUNNERS.map(() => ({
    deps: undefined as readonly unknown[] | undefined,
    cleanup: undefined as (() => void) | undefined,
  }));
  const eligibility: NewSessionWorktreeEligibility = options.eligibility ?? { status: 'probing' };
  const baseRepo = eligibility.status === 'eligible' ? eligibility.baseRepo : '';
  const worktreeBranchPreferenceKey = baseRepo ? `dev-a\u0000${baseRepo}` : '';
  const worktreeConnectionEpoch = 1;
  const worktreePresenceEpoch = 1;
  const workingDir = '/work/app';

  const render = () => {
    worktreeProbeActiveRef.current = host.active;
    worktreeBranchPreferenceSyncKeyRef.current = worktreeBranchPreferenceKey
      ? `${worktreeBranchPreferenceKey}\u0000${worktreeConnectionEpoch}\u0000${worktreePresenceEpoch}`
      : '';
    worktreeBranchTargetRef.current = { deviceId: 'dev-a', workingDir };
    const bindings: Bindings = {
      useEffect: undefined,
      draft: { workspaceKind: 'project', workingDir },
      worktreeDetectSeqRef,
      selectedDeviceId: 'dev-a',
      worktreeConnectionEpoch,
      worktreePresenceEpoch,
      worktreeDetectRetryNonce: nonces.detect,
      worktreeDetectRetry,
      setWorktreeDetectRetryNonce,
      deviceLinkStatus: 'online',
      initialWorktreeProbeEligibility,
      getCachedWorktreeDetectCwd: () => null,
      resolveWorktreeEligibility,
      worktreeEligibilityRef,
      setWorktreeProbe,
      captureWorktreeRepoCacheScope: () => null,
      withTransientRemoteRetry,
      openLink,
      maker,
      putCachedWorktreeDetectCwd: () => undefined,
      worktreeEligibilityFromError,
      worktreeBranchPreferencePullSeqRef,
      worktreeEligibility: eligibility,
      branchSelectsWorktreeSource: options.branchSelectsWorktreeSource ?? false,
      worktreeBranchSheetOpen: false,
      worktreeBranchPreferencePullRetryNonce: nonces.pull,
      worktreeBranchPreferencePullRetry,
      setWorktreeBranchPreferencePullRetryNonce,
      worktreeBranchPreferenceSyncKey: worktreeBranchPreferenceSyncKeyRef.current,
      worktreeBranchPreferenceKey,
      worktreeBranchPreferenceAuthorityReadRef,
      remoteSessionStore,
      worktreeBranchPreferenceReadyKeyRef,
      setWorktreeBranchPreferenceReadyKey,
      setWorktreeBranchPreferenceErrorKey,
      shouldAcceptWorktreeBranchListResult,
      worktreeBranchTargetRef,
      isValidWorktreeBranchPreferenceSnapshot,
      setWorktreeBranchCompatibilitySelection,
      worktreeBranchPreferenceTransactionRef,
      isWorktreeChannelNotAllowedError,
      worktreeProbeActive: host.active,
    };
    EFFECT_RUNNERS.forEach(({ run: runEffect, probe }, index) => {
      const slot = slots[index];
      runEffect({
        ...bindings,
        ...(probe ? { withTransientRemoteRetry: probeRetry(probe) } : {}),
        useEffect: (setup: () => void | (() => void), deps?: readonly unknown[]) => {
          const previous = slot.deps;
          if (previous && deps && deps.length === previous.length && deps.every((value, i) => Object.is(value, previous[i]))) {
            return;
          }
          slot.cleanup?.();
          const cleanup = setup();
          slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
          slot.deps = deps;
        },
      });
    });
  };

  render();
  return {
    openLink,
    detectCwd,
    getNewMakerWorktreeBranchPref,
    setWorktreeProbe,
    setWorktreeBranchPreferenceReadyKey,
    setWorktreeBranchPreferenceErrorKey,
    probeTimes: (probe: ProbeName) => probeStarts.filter((entry) => entry.probe === probe).map((entry) => entry.at),
    render,
    setActive: (value: boolean, shouldRender = true) => {
      host.active = value;
      if (shouldRender) render();
    },
    replaceMaker: (shouldRender = true) => {
      host.makerId += 1;
      maker = makeMaker();
      if (shouldRender) render();
    },
    markPreferenceReady: () => {
      worktreeBranchPreferenceReadyKeyRef.current = worktreeBranchPreferenceSyncKeyRef.current;
    },
    unmount: () => {
      for (const slot of slots) {
        slot.cleanup?.();
        slot.cleanup = undefined;
        slot.deps = undefined;
      }
    },
  };
}

const gaps = (times: number[]) => times.slice(1).map((at, index) => at - times[index]);

describe('new.tsx worktree 探测 effect 的定时重试(执行路由里真实的 effect)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('detectCwd 探测连续失败时按 1.5s / 3s / 6s / 12s / 12s / 12s 退避,第 6 次定时重试后停止', async () => {
    const host = mountProbeEffects();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(host.probeTimes('detect')).toHaveLength(7);
    expect(gaps(host.probeTimes('detect'))).toEqual(PROBE_GAPS);
    expect(host.setWorktreeProbe).toHaveBeenLastCalledWith(expect.objectContaining({
      eligibility: { status: 'recovering' },
    }));
    host.unmount();
  });

  it('页面不在前台时 detectCwd 探测失败后不重试,回到前台补探一次并从 1.5s 继续退避', async () => {
    const host = mountProbeEffects({ active: false });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(host.probeTimes('detect')).toHaveLength(1);
    host.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.probeTimes('detect')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(host.probeTimes('detect')).toHaveLength(8);
    expect(gaps(host.probeTimes('detect')).slice(1)).toEqual(PROBE_GAPS);
    host.unmount();
  });

  it('定时重试在页面离开期间到点则跳过,回到前台时补探一次', async () => {
    const host = mountProbeEffects();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.probeTimes('detect')).toHaveLength(1);
    host.setActive(false);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(host.probeTimes('detect')).toHaveLength(1);
    host.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.probeTimes('detect')).toHaveLength(2);
    host.unmount();
  });

  it('到达上限后停在 recovering,每次回到前台只补探一次', async () => {
    const host = mountProbeEffects();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(host.probeTimes('detect')).toHaveLength(7);
    for (const count of [8, 9]) {
      host.setActive(false);
      host.setActive(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(host.probeTimes('detect')).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1000);
      expect(host.probeTimes('detect')).toHaveLength(count);
    }
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(host.probeTimes('detect')).toHaveLength(9);
    host.unmount();
  });

  it('回到前台与依赖变化落在同一次渲染时只探测一次', async () => {
    const host = mountProbeEffects();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(host.probeTimes('detect')).toHaveLength(7);
    host.setActive(false);
    await vi.advanceTimersByTimeAsync(0);
    host.setActive(true, false);
    host.replaceMaker(false);
    host.render();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.probeTimes('detect')).toHaveLength(8);
    host.unmount();
  });

  it('探测成功即结束重试序列:之后同一目标再失败时从 1.5s 重新开始', async () => {
    let attempts = 0;
    const host = mountProbeEffects({
      detectCwd: async () => {
        attempts += 1;
        if (attempts !== 3) throw new Error(TRANSIENT_FAILURE);
        return {
          isGitRepo: true,
          isInsideWorktree: false,
          gitInstalled: true,
          currentBranch: 'main',
          repoRoot: '/work/repo',
          supportsRecoveryKeyDiscard: true,
        };
      },
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.probeTimes('detect')).toHaveLength(2);
    expect(host.setWorktreeProbe).toHaveBeenLastCalledWith(expect.objectContaining({
      eligibility: { status: 'eligible', baseRepo: '/work/repo', sourceBranch: 'main' },
    }));
    host.replaceMaker();
    await vi.advanceTimersByTimeAsync(3700);
    expect(gaps(host.probeTimes('detect'))).toEqual([1750, 250, 1750]);
    host.unmount();
  });

  it('分支偏好拉取连续失败时同样退避,第 6 次定时重试后停在失败态', async () => {
    const host = mountProbeEffects({ eligibility: ELIGIBLE, branchSelectsWorktreeSource: true });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(host.probeTimes('pull')).toHaveLength(7);
    expect(gaps(host.probeTimes('pull'))).toEqual(PROBE_GAPS);
    expect(host.setWorktreeBranchPreferenceErrorKey).toHaveBeenLastCalledWith('dev-a\u0000/work/repo');
    expect(host.setWorktreeBranchPreferenceReadyKey).toHaveBeenLastCalledWith(null);
    host.unmount();
  });

  it('页面不在前台时分支偏好拉取失败后不重试,回到前台补拉一次', async () => {
    const host = mountProbeEffects({ active: false, eligibility: ELIGIBLE, branchSelectsWorktreeSource: true });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(host.probeTimes('pull')).toHaveLength(1);
    host.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.probeTimes('pull')).toHaveLength(2);
    host.unmount();
  });

  it('离开期间偏好已由推送就绪时,回到前台不再补拉', async () => {
    const host = mountProbeEffects({ eligibility: ELIGIBLE, branchSelectsWorktreeSource: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.probeTimes('pull')).toHaveLength(1);
    host.setActive(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.probeTimes('pull')).toHaveLength(1);
    host.markPreferenceReady();
    host.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.probeTimes('pull')).toHaveLength(1);
    host.unmount();
  });
});

const TRACKER_WIRING_NAMES = [
  'createWorktreeProbeRetryTracker',
  'worktreeProbeActiveRef',
  'setWorktreeDetectRetryNonce',
  'worktreeBranchPreferenceReadyKeyRef',
  'worktreeBranchPreferenceSyncKeyRef',
  'setWorktreeBranchPreferencePullRetryNonce',
] as const;

function buildRouteTracker(marker: string, bindings: Record<(typeof TRACKER_WIRING_NAMES)[number], unknown>) {
  const call = findCall('createWorktreeProbeRetryTracker', marker);
  if (!call) return undefined;
  const build = new Function(
    ...TRACKER_WIRING_NAMES,
    `${transpile(`const build = () => ${call.getText(routeSource)};`)}\nreturn build;`,
  ) as (...values: unknown[]) => () => unknown;
  return build(...TRACKER_WIRING_NAMES.map((name) => bindings[name]))() as ReturnType<typeof createWorktreeProbeRetryTracker>;
}

describe('new.tsx 把两个探测的重试 tracker 接到前台状态与各自的 nonce', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('detectCwd 探测的 tracker:前台 ref 为 false 时不排定时器,回到前台 resume 只递增 detect 的 nonce', async () => {
    const worktreeProbeActiveRef = { current: false };
    const setWorktreeDetectRetryNonce = vi.fn();
    const setWorktreeBranchPreferencePullRetryNonce = vi.fn();
    const tracker = buildRouteTracker('setWorktreeDetectRetryNonce', {
      createWorktreeProbeRetryTracker,
      worktreeProbeActiveRef,
      setWorktreeDetectRetryNonce,
      worktreeBranchPreferenceReadyKeyRef: { current: null },
      worktreeBranchPreferenceSyncKeyRef: { current: '' },
      setWorktreeBranchPreferencePullRetryNonce,
    });
    expect(tracker).toBeDefined();
    tracker?.sync('dev-a');
    tracker?.begin();
    tracker?.failed();
    tracker?.dispose();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(setWorktreeDetectRetryNonce).not.toHaveBeenCalled();
    worktreeProbeActiveRef.current = true;
    expect(tracker?.resume()).toBe(true);
    expect(tracker?.resume()).toBe(false);
    expect(setWorktreeDetectRetryNonce).toHaveBeenCalledTimes(1);
    expect(setWorktreeDetectRetryNonce).toHaveBeenCalledWith(expect.any(Function));
    expect(setWorktreeBranchPreferencePullRetryNonce).not.toHaveBeenCalled();
  });

  it('分支偏好拉取的 tracker:偏好已就绪时定时器到点不再重试,resume 也不补发', async () => {
    const setWorktreeDetectRetryNonce = vi.fn();
    const setWorktreeBranchPreferencePullRetryNonce = vi.fn();
    const worktreeBranchPreferenceReadyKeyRef = { current: null as string | null };
    const worktreeBranchPreferenceSyncKeyRef = { current: 'dev-a\u0000/work/repo\u00001\u00001' };
    const tracker = buildRouteTracker('setWorktreeBranchPreferencePullRetryNonce', {
      createWorktreeProbeRetryTracker,
      worktreeProbeActiveRef: { current: true },
      setWorktreeDetectRetryNonce,
      worktreeBranchPreferenceReadyKeyRef,
      worktreeBranchPreferenceSyncKeyRef,
      setWorktreeBranchPreferencePullRetryNonce,
    });
    expect(tracker).toBeDefined();
    tracker?.sync('dev-a');
    tracker?.begin();
    tracker?.failed();
    worktreeBranchPreferenceReadyKeyRef.current = worktreeBranchPreferenceSyncKeyRef.current;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(setWorktreeBranchPreferencePullRetryNonce).not.toHaveBeenCalled();
    expect(tracker?.resume()).toBe(false);
    expect(setWorktreeDetectRetryNonce).not.toHaveBeenCalled();
  });
});
