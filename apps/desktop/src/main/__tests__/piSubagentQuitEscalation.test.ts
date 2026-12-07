import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { QUIT_RESWEEP_BUDGET_MS } from '../quit-budget';

function readSourceNormalized(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

const source = readSourceNormalized('../bootstrap-electron.ts');

describe('PI Subagent quit sweep', () => {
  function quitHookSource(): string {
    const start = source.indexOf("onQuit(\n  'pi-subagent-runners',");
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf("  'async',\n);", start);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  }

  it('escalates to the identity-verified kill, like the account boundary does', () => {
    const hook = quitHookSource();
    expect(hook).toContain('killUnresponsiveRunners: true');
    expect(hook).toContain('hostPid: process.pid');
  });

  it('raises the launch fence before the sweep and keeps holding it', () => {
    const hook = quitHookSource();
    const fence = hook.indexOf('acquirePiSubagentLaunchFence(agentHome)');
    const sweep = hook.indexOf('stopAllPiSubagentRunsForExit(agentHome');
    expect(fence).toBeGreaterThan(-1);
    expect(sweep).toBeGreaterThan(fence);
    const acquire = hook.slice(fence, sweep);
    expect(acquire).toContain('catch');
    expect(acquire).toMatch(/piSubagentLog\.warn/);
    expect(hook).toContain('releaseQuitLaunchFence = await acquirePiSubagentLaunchFence');
    expect(hook).not.toContain('} finally {');
    expect([...source.matchAll(/releaseQuitLaunchFence = null;/g)]).toHaveLength(1);
    expect(hook).not.toContain('releaseQuitLaunchFence = null;');
  });

  it('finishes with a post-async sweep that is the one to drop the fence', () => {
    const start = source.indexOf("onQuit(\n  'pi-subagent-final-sweep',");
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf("  'post-async',\n);", start);
    expect(end).toBeGreaterThan(start);
    const hook = source.slice(start, end);
    expect(hook).toContain('killUnresponsiveRunners: true');
    expect(hook).toContain('hostPid: process.pid');
    expect(hook).toMatch(/stopAllPiSubagentRunsForExit\(agentHome, 1_000,/);
    expect(hook).toContain('killBudgetMs: 1_500');
    expect(hook).toMatch(/piSubagentLog\.error/);
    const guard = hook.indexOf('if (makerShutdownSettled) {');
    expect(guard).toBeGreaterThan(-1);
    const guardEnd = hook.indexOf('} else {', guard);
    expect(guardEnd).toBeGreaterThan(guard);
    const releaseSites = [...hook.matchAll(/releaseQuitLaunchFence = null;/g)];
    expect(releaseSites).toHaveLength(1);
    expect(releaseSites[0]!.index!).toBeGreaterThan(guard);
    expect(releaseSites[0]!.index!).toBeLessThan(guardEnd);
    expect(hook.slice(guardEnd)).toMatch(/piSubagentLog\.error/);
  });

  describe('a quit that could not raise its fence', () => {
    function finalSweepSource(): string {
      const start = source.indexOf("onQuit(\n  'pi-subagent-final-sweep',");
      expect(start).toBeGreaterThanOrEqual(0);
      const end = source.indexOf("  'post-async',\n);", start);
      expect(end).toBeGreaterThan(start);
      return source.slice(start, end);
    }

    it('tracks whether the fence really went up, not just whether it was released', () => {
      expect(source).toContain('let quitLaunchFenceRaised = false;');
      const asyncHook = source.slice(
        source.indexOf("onQuit(\n  'pi-subagent-runners',"),
        source.indexOf("onQuit(\n  'shutdown-maker',"),
      );
      expect(asyncHook).toContain('quitLaunchFenceRaised = true;');
    });

    it('retries the fence before the final scan, and scans after it', () => {
      const hook = finalSweepSource();
      const retry = hook.indexOf('if (!quitLaunchFenceRaised) {');
      const acquire = hook.indexOf('acquirePiSubagentLaunchFence(agentHome)', retry);
      const scan = hook.indexOf('stopAllPiSubagentRunsForExit(agentHome, 1_000,');
      expect(retry).toBeGreaterThan(-1);
      expect(acquire).toBeGreaterThan(retry);
      expect(scan).toBeGreaterThan(acquire);
      expect(hook.slice(acquire, scan)).toContain('quitLaunchFenceRaised = true;');
    });

    it('keeps re-scanning while fenceless and the parent is unproven', () => {
      const hook = finalSweepSource();
      const loop = hook.indexOf('if (!quitLaunchFenceRaised && !makerShutdownSettled) {');
      expect(loop).toBeGreaterThan(-1);
      expect(hook.slice(loop)).toContain('while (!makerShutdownSettled && Date.now() < deadline)');
      expect(source).toContain(
        'const FENCELESS_QUIT_RESWEEP_BUDGET_MS = QUIT_RESWEEP_BUDGET_MS;',
      );
      expect(QUIT_RESWEEP_BUDGET_MS).toBe(2_500);
      expect(hook.slice(loop)).toContain('stopAllPiSubagentRunsForExit(agentHome, 300,');
    });

    it('does not claim to hold a fence it never raised', () => {
      const hook = finalSweepSource();
      expect(hook).toContain('} else if (quitLaunchFenceRaised) {');
      const holding = hook.indexOf('holding the PI Subagent ');
      const fenceless = hook.indexOf('no PI Subagent launch fence and no proof the parent is down');
      expect(holding).toBeGreaterThan(-1);
      expect(fenceless).toBeGreaterThan(holding);
      const fencelessBranch = hook.slice(hook.lastIndexOf('} else {', fenceless));
      expect(fencelessBranch).not.toContain('holding the PI Subagent');
      expect(fencelessBranch).toContain('could still publish a durable runner after the last scan');
    });
  });

  it('only calls the parent down when shutdownMaker actually finished', () => {
    expect([...source.matchAll(/let makerShutdownSettled = false;/g)]).toHaveLength(1);
    const start = source.indexOf("onQuit(\n  'shutdown-maker',");
    expect(start).toBeGreaterThanOrEqual(0);
    const hook = source.slice(start, source.indexOf("  'async',\n);", start));
    const awaited = hook.indexOf('await shutdownMaker();');
    const marked = hook.indexOf('makerShutdownSettled = true;');
    expect(awaited).toBeGreaterThan(-1);
    expect(marked).toBeGreaterThan(awaited);
    expect(hook).not.toContain('try {');
    expect([...source.matchAll(/makerShutdownSettled = true;/g)]).toHaveLength(1);
    const guard = hook.indexOf('if (piSessionFailures > 0) {');
    expect(guard).toBeGreaterThan(awaited);
    expect(guard).toBeLessThan(marked);
    expect(hook.slice(guard, marked)).toContain('return;');
    expect(hook.slice(guard, marked)).toMatch(/piSubagentLog\.error/);
    expect(start).toBeLessThan(source.indexOf("onQuit('pi-env'"));
    expect(start).toBeLessThan(source.indexOf("onQuit('remote-ssh-pool'"));
  });

  it('leaves a stop budget that fits inside the bounded async quit phase', () => {
    expect(quitHookSource()).toMatch(/stopAllPiSubagentRunsForExit\(agentHome, 2_500,/);
    const budget = Number(source.match(/installQuitHandler\((\d+)\);/)?.[1]);
    expect(budget).toBeGreaterThan(2_500 + 800);
    expect(budget).toBeLessThan(20_000);
  });

  it('reports survivors as an error rather than an acknowledged stop', () => {
    const hook = quitHookSource();
    const failureBranch = hook.slice(hook.indexOf('if (!stopped)'));
    expect(failureBranch).toContain('piSubagentLog.error');
    expect(failureBranch).toMatch(/survived stop and identity-verified kill/);
  });

  it('aborts the account boundary when runners cannot be confirmed stopped', () => {
    expect(source).toContain('class PiSubagentAccountBoundaryError extends Error');
    const teardown = source.slice(
      source.indexOf('async function teardownAuthAccountBoundary(reason: string)'),
    );
    const sweep = teardown.indexOf('const stopped = await stopAllPiSubagentRunsForExit(');
    const body = teardown.slice(sweep, teardown.indexOf('resetMaker();', sweep));
    expect(sweep).toBeGreaterThan(-1);
    expect(body).toContain('throw new PiSubagentAccountBoundaryError(reason, err);');
    expect(body).toContain('if (!stopped) throw new PiSubagentAccountBoundaryError(reason);');
    const handler = teardown.slice(teardown.indexOf('} catch (err) {', sweep));
    const rethrow = handler.indexOf('throw err;');
    const nonFatal = handler.indexOf('(non-fatal)');
    expect(rethrow).toBeGreaterThan(-1);
    expect(rethrow).toBeLessThan(nonFatal);
    expect(teardown.indexOf('resetMaker();', sweep)).toBeGreaterThan(sweep);
    expect(teardown.indexOf('lifecycleDbClientManager.dispose(reason)', sweep)).toBeGreaterThan(sweep);
  });

  it('disposes goals before waiting for the account-boundary fence', () => {
    const teardown = source.slice(
      source.indexOf('async function teardownAuthAccountBoundary(reason: string)'),
      source.indexOf('authManager.setAccountSwitchTeardown('),
    );
    const reset = teardown.indexOf('resetGoalController();');
    const firstAwait = teardown.indexOf('await ');
    const acquire = teardown.indexOf('acquirePiSubagentLaunchFence(');
    expect(reset).toBeGreaterThan(-1);
    expect(firstAwait).toBeGreaterThan(reset);
    expect(acquire).toBeGreaterThan(firstAwait);
    expect(teardown.slice(firstAwait, acquire)).toBe('await ');
  });

  it('restores the outgoing account goals when launch-fence acquisition aborts', () => {
    const teardown = source.slice(
      source.indexOf('async function teardownAuthAccountBoundary(reason: string)'),
      source.indexOf('authManager.setAccountSwitchTeardown('),
    );
    const acquire = teardown.indexOf('acquirePiSubagentLaunchFence(');
    const acquireCatch = teardown.indexOf('} catch (err) {', acquire);
    const abort = teardown.indexOf('throw new PiSubagentAccountBoundaryError(', acquireCatch);
    const restore = teardown.indexOf('startGoalController({', acquireCatch);
    expect(acquireCatch).toBeGreaterThan(acquire);
    expect(restore).toBeGreaterThan(acquireCatch);
    expect(restore).toBeLessThan(abort);
    const recovery = teardown.slice(acquireCatch, abort);
    expect(recovery).toContain('const maker = getMakerCore();');
    expect(recovery).toContain('getDb: () => getDbClient().drizzle');
    expect(recovery).toContain('createAutomationUserTurnGitBaselineHooks()');
    expect(recovery).toContain('void attemptStartScheduler();');
    expect(recovery).not.toContain('await attemptStartScheduler()');
    const startup = source.slice(
      source.indexOf('let attemptStartSchedulerBarrier: Promise<void>'),
      source.indexOf('const _scheduleIpcRegistered'),
    );
    expect(startup).toContain(
      'attemptStartSchedulerBarrier.then(() => attemptStartSchedulerOnce())',
    );
    expect(startup).toContain('attemptStartSchedulerBarrier = attempt.catch(() => undefined)');
  });

  it('raises the account-boundary fence before the remaining destructive teardown', () => {
    const teardown = source.slice(
      source.indexOf('async function teardownAuthAccountBoundary(reason: string)'),
      source.indexOf('authManager.setAccountSwitchTeardown('),
    );
    const acquire = teardown.indexOf('acquirePiSubagentLaunchFence(');
    expect(acquire).toBeGreaterThan(-1);
    for (const destructive of [
      'suspendInputDeviceTaskSlots();',
      'skillhubAutoSyncService.cancelInFlight();',
      'setCustomProviders([]);',
      'clearModelVisibilityMirror();',
      'await getMirrorCache().clearAll();',
      'stopImConnection(reason)',
      'resetSchedulerReady();',
      'lifecycleDbClientManager.dispose(reason)',
    ]) {
      expect(teardown.indexOf(destructive)).toBeGreaterThan(acquire);
    }
    expect(teardown.slice(acquire)).toContain("'the PI Subagent launch fence could not be raised'");
    const release = teardown.indexOf('const releaseFence = releaseBoundaryLaunchFence;');
    expect(release).toBeGreaterThan(teardown.indexOf('lifecycleDbClientManager.dispose(reason)'));
    expect(teardown.lastIndexOf('} finally {', release)).toBeGreaterThan(acquire);
  });

  it('replaces the shut-down Maker when it aborts the handover with nothing attached', () => {
    const teardown = source.slice(
      source.indexOf('async function teardownAuthAccountBoundary(reason: string)'),
    );
    const handler = teardown.slice(teardown.indexOf('if (err instanceof PiSubagentAccountBoundaryError) {'));
    const reset = handler.indexOf('if (shutdownRan && retainedPiSessions === 0) resetMaker();');
    const rethrow = handler.indexOf('throw err;');
    expect(reset).toBeGreaterThan(-1);
    expect(rethrow).toBeGreaterThan(reset);

    const shutdownCall = teardown.indexOf("await maker.shutdown({ reason: 'account-boundary' })");
    expect(teardown.indexOf('if (maker) shutdownRan = true;')).toBeLessThan(shutdownCall);
    expect(teardown).toContain('let shutdownRan = false;');
    expect(teardown.indexOf('let shutdownRan = false;'))
      .toBeGreaterThan(teardown.indexOf('the PI Subagent launch fence could not be raised'));
  });

  it('records that a handover aborted after teardown had already run', () => {
    const teardown = source.slice(
      source.indexOf('function markAccountBoundaryAbortedMidTeardown('),
      source.indexOf('authManager.setAccountSwitchTeardown('),
    );
    const handler = teardown.slice(teardown.indexOf('if (err instanceof PiSubagentAccountBoundaryError) {'));
    const mark = handler.indexOf('markAccountBoundaryAbortedMidTeardown(reason);');
    expect(mark).toBeGreaterThan(-1);
    expect(handler.indexOf('throw err;')).toBeGreaterThan(mark);
    expect(teardown).toContain('if (!stopped) throw new PiSubagentAccountBoundaryError(reason);');
    expect(teardown).toContain('if (piSessionFailures.length > 0) {');
    expect(source.indexOf("'the PI Subagent launch fence could not be raised'"))
      .toBeLessThan(source.indexOf('markAccountBoundaryAbortedMidTeardown(reason);'));
    for (const named of ['custom provider catalog', 'IM, scheduler,', 'restarted']) {
      expect(source).toContain(named);
    }
    const marker = source.slice(
      source.indexOf('function markAccountBoundaryAbortedMidTeardown('),
      source.indexOf('async function teardownAuthAccountBoundary(reason: string)'),
    );
    expect(marker).not.toContain('showAccountBoundaryAbortNotice');
    expect(marker).not.toContain('accountBoundaryAbort.title');
    const guard = marker.indexOf('if (accountBoundaryAbortedMidTeardown !== null) return;');
    expect(guard).toBeGreaterThan(-1);
    expect(source).toContain('clearAccountBoundaryAbortMark();');
    const teardownBody = source.slice(
      source.indexOf('async function teardownAuthAccountBoundary(reason: string)'),
      source.indexOf('authManager.setAccountSwitchTeardown('),
    );
    expect(teardownBody.indexOf('clearAccountBoundaryAbortMark();'))
      .toBeGreaterThan(teardownBody.indexOf('if (blockingFailures.length > 0) {'));
  });

  it('keeps the Maker when a session it still holds failed to detach', () => {
    const teardown = source.slice(
      source.indexOf('async function teardownAuthAccountBoundary(reason: string)'),
    );
    const assign = teardown.indexOf('retainedPiSessions = piSessionFailures.length;');
    const abort = teardown.indexOf('if (piSessionFailures.length > 0) {');
    expect(assign).toBeGreaterThan(-1);
    expect(abort).toBeGreaterThan(assign);
    expect(teardown).toContain('let retainedPiSessions = 0;');
  });

  it('fences durable launches across the whole account boundary, and always lowers it', () => {
    const teardown = source.slice(
      source.indexOf('async function teardownAuthAccountBoundary(reason: string)'),
    );
    const raise = teardown.indexOf('acquirePiSubagentLaunchFence(');
    const shutdown = teardown.indexOf("maker.shutdown({ reason: 'account-boundary' })");
    const sweep = teardown.indexOf('stopAllPiSubagentRunsForExit(');
    expect(raise).toBeGreaterThan(-1);
    expect(shutdown).toBeGreaterThan(raise);
    expect(sweep).toBeGreaterThan(shutdown);
    expect(raise).toBeLessThan(teardown.indexOf('suspendInputDeviceTaskSlots();'));
    const acquire = teardown.slice(raise, teardown.indexOf('suspendInputDeviceTaskSlots();'));
    expect(acquire).not.toMatch(/authBoundaryLog\.warn/);
    expect(acquire).toContain('throw new PiSubagentAccountBoundaryError(');
    expect(acquire).toContain("'the PI Subagent launch fence could not be raised'");
    const release = teardown.indexOf('releaseBoundaryLaunchFence = null;');
    expect(release).toBeGreaterThan(sweep);
    const finallyBlock = teardown.lastIndexOf('} finally {', release);
    expect(finallyBlock).toBeGreaterThan(-1);
    expect(finallyBlock).toBeLessThan(release);
    expect(teardown.indexOf('throw new PiSubagentAccountBoundaryError(reason);'))
      .toBeLessThan(finallyBlock);
    const suppression = teardown.indexOf('const releaseEndedSuppression = beginSessionTurnEndedSuppression();');
    expect(suppression).toBeGreaterThan(raise);
    const suppressionTry = teardown.indexOf('try {', suppression);
    const suppressionRelease = teardown.indexOf('releaseEndedSuppression();');
    expect(suppressionTry).toBeLessThan(suppressionRelease);
    expect(teardown.lastIndexOf('} finally {', suppressionRelease)).toBeGreaterThan(suppressionTry);
    expect(finallyBlock).toBeGreaterThan(suppressionRelease);
  });

  it('treats a PI session that would not detach as a failed reclaim', () => {
    const teardown = source.slice(
      source.indexOf('async function teardownAuthAccountBoundary(reason: string)'),
    );
    const shutdown = teardown.indexOf("await maker.shutdown({ reason: 'account-boundary' })");
    const collect = teardown.indexOf("(shutdownReport?.sessionFailures ?? [])");
    const sweep = teardown.indexOf('const stopped = await stopAllPiSubagentRunsForExit(');
    const abort = teardown.indexOf('if (piSessionFailures.length > 0) {');
    expect(shutdown).toBeGreaterThan(-1);
    expect(collect).toBeGreaterThan(shutdown);
    expect(sweep).toBeGreaterThan(collect);
    expect(abort).toBeGreaterThan(sweep);
    expect(teardown.slice(collect, sweep)).toContain("failure.agentKind === 'pi'");
    expect(teardown.indexOf('resetMaker();', sweep)).toBeGreaterThan(abort);
    expect(teardown.slice(collect, sweep)).toContain('.filter(');
    expect(teardown.slice(abort)).toContain('(non-fatal)');
  });

  it('keeps the account-boundary sweep on the same escalation contract', () => {
    const boundary = source.slice(
      source.indexOf('const stopped = await stopAllPiSubagentRunsForExit('),
    );
    expect(boundary.slice(0, 800)).toContain('killUnresponsiveRunners: true');
  });
});
