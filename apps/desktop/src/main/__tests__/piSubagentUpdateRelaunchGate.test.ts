import { readFileSync } from 'node:fs';
import ts from 'typescript';

import { describe, expect, it } from 'vitest';

function readSourceNormalized(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

const source = readSourceNormalized('../updateService.ts');
const macScript = readSourceNormalized('../updateScriptMacOS.ts');

describe('PI Subagent reclaim before an update relaunch', () => {
  it('reclaims with the escalation scope on a bounded budget', () => {
    const reclaim = source.slice(
      source.indexOf('async function reclaimSubagentRunnersOnce('),
      source.indexOf('async function reclaimSubagentRunnersForRelaunch('),
    );
    expect(reclaim).toContain('killUnresponsiveRunners: true');
    expect(reclaim).toContain('hostPid: process.pid');
    expect(reclaim).toMatch(/stopAllPiSubagentRunsForExit\(agentHome, 2_000,/);
    expect(reclaim).toContain('Promise.race([');
    expect(reclaim).toContain('setTimeout(() => resolve(false), 4_000)');
    expect(reclaim).toContain('catch (err)');
  });

  it('reclaims until the agent home is stable, not just until one pass succeeds', () => {
    const loop = source.slice(
      source.indexOf('async function reclaimSubagentRunnersForRelaunch('),
      source.indexOf('async function executeRelaunch('),
    );
    expect(loop).toContain('SUBAGENT_RECLAIM_MAX_ROUNDS');
    expect(loop).toMatch(/if \(!await reclaimSubagentRunnersOnce\(agentHome\)\) return 'unconfirmed';/);
    expect(loop).toContain('hasActivePiSubagentRunsSync(agentHome, { hostPid: process.pid })');
    expect(loop).toMatch(/if \(!stillActive\) return 'reclaimed';/);
    const tail = loop.slice(loop.lastIndexOf('if (Date.now() >= deadline) break;'));
    expect(tail).toContain("return 'unconfirmed';");
    expect(source).toContain('const SUBAGENT_RECLAIM_TOTAL_MS = 6_000;');
  });

  it('raises a cross-process fence before the first sweep and drops it on refusal', () => {
    const loop = source.slice(
      source.indexOf('async function reclaimSubagentRunnersForRelaunch('),
      source.indexOf('async function executeRelaunch('),
    );
    const fence = loop.indexOf('acquirePiSubagentLaunchFence(agentHome)');
    const firstSweep = loop.indexOf('reclaimSubagentRunnersOnce(agentHome)');
    expect(fence).toBeGreaterThan(-1);
    expect(firstSweep).toBeGreaterThan(fence);
    expect(loop).toContain("if (!releaseSubagentLaunchFence) return 'unconfirmed';");
    const deferCheck = loop.indexOf('hasActivePiSubagentRunsSync(agentHome, { hostPid: process.pid })', fence);
    expect(deferCheck).toBeGreaterThan(fence);
    expect(deferCheck).toBeLessThan(firstSweep);
    expect(loop.slice(fence, firstSweep)).toContain("return 'deferred';");
    const wrapper = source.slice(
      source.indexOf('async function executeRelaunch('),
      source.indexOf('async function executeRelaunchUnguarded('),
    );
    expect(wrapper).toMatch(/finally \{[\s\S]*clearSubagentLaunchFence\(\)/);
  });

  it('drops the fence on the failures that land after the executor returned', () => {
    const handler = source.slice(
      source.indexOf('function handleApplyFailure(reason: string): void {'),
    );
    const body = handler.slice(0, handler.indexOf("setStatus('error'"));
    expect(body).toContain('clearSubagentLaunchFence()');
    const windows = source.slice(
      source.indexOf('function executeUpdateWindows('),
      source.indexOf('function executeUpdateMacOS('),
    );
    expect(windows).toContain("handleApplyFailure('spawn_timeout');");
    expect(windows).toContain("handleApplyFailure(err.code ?? 'unknown');");
    const spawned = windows.slice(windows.indexOf("child.on('spawn'"), windows.indexOf("child.on('error'"));
    expect(spawned).toContain('forceQuit();');
    expect(spawned).not.toContain('handleApplyFailure');
    expect(body).not.toContain('fs.rm');
    expect(source).toContain('async function clearSubagentLaunchFence(): Promise<void> {');
  });

  it('gates before the updater is spawned, because a later refusal is not one', () => {
    expect(macScript).toContain('exitKillAfterSeconds');
    const relaunch = source.slice(source.indexOf('async function executeRelaunch('));
    const gate = relaunch.indexOf('const subagentGate = await reclaimSubagentRunnersForRelaunch(');
    const attempts = relaunch.indexOf('const applyAttempts = incrementApplyAttempts();');
    const windows = relaunch.indexOf('executeUpdateWindows(readyFilePath, theme);');
    const mac = relaunch.indexOf('executeUpdateMacOS(readyFilePath, applyAttempts);');
    expect(gate).toBeGreaterThan(-1);
    expect(attempts).toBeGreaterThan(gate);
    expect(windows).toBeGreaterThan(gate);
    expect(mac).toBeGreaterThan(attempts);
  });

  it('cancels the relaunch instead of exiting when the reclaim is unconfirmed', () => {
    const relaunch = source.slice(source.indexOf('async function executeRelaunch('));
    const gate = relaunch.indexOf('const subagentGate = await reclaimSubagentRunnersForRelaunch(');
    const branch = relaunch.slice(gate, relaunch.indexOf('incrementApplyAttempts();', gate));
    expect(branch).toContain("handleApplyFailure('subagent_reclaim_unconfirmed')");
    expect(branch).toContain('return;');
    expect(branch).toMatch(/could not be confirmed stopped/);
  });

  it('never rejects, because both entry points are fire-and-forget', () => {
    expect(source).toContain('async function executeRelaunch(');
    const wrapper = source.slice(
      source.indexOf('async function executeRelaunch('),
      source.indexOf('async function executeRelaunchUnguarded('),
    );
    expect(wrapper).toMatch(/try \{\s*await executeRelaunchUnguarded\(theme, options\);\s*\} catch/);
    expect(wrapper).toContain("handleApplyFailure('relaunch_failed')");
    const guarded = source.slice(source.indexOf('async function executeRelaunchUnguarded('));
    expect(guarded.indexOf('reclaimSubagentRunnersForRelaunch(')).toBeGreaterThan(-1);
    expect(guarded.indexOf('fs.statSync(readyFilePath).size')).toBeGreaterThan(-1);
  });

  it('keeps every relaunch entry point on the awaited path', () => {
    const tree = ts.createSourceFile('updateService.ts', source, ts.ScriptTarget.Latest, true);
    const entries: Array<{ theme: string; dispatch: ts.SyntaxKind; options: string | undefined }> = [];
    const unguardedCalls: ts.CallExpression[] = [];
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === 'executeRelaunch') {
          entries.push({ theme: node.arguments[0].getText(tree), dispatch: node.parent.kind, options: node.arguments[1]?.getText(tree) });
        }
        if (node.expression.text === 'executeRelaunchUnguarded') unguardedCalls.push(node);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    expect(entries).toEqual([
      { theme: 'theme', dispatch: ts.SyntaxKind.VoidExpression, options: '{ autoPolicy: policy }' },
      { theme: 'resolvedRelaunchTheme', dispatch: ts.SyntaxKind.AwaitExpression, options: expect.stringContaining('shouldProceed') },
      { theme: 'resolved', dispatch: ts.SyntaxKind.VoidExpression, options: undefined },
    ]);
    expect(unguardedCalls).toHaveLength(1);
    expect(unguardedCalls[0].parent.kind).toBe(ts.SyntaxKind.AwaitExpression);
  });
});
