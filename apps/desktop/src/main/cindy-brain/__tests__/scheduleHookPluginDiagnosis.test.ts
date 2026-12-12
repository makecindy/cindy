import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { diagnoseScheduleHookPlugin } from '../scheduleHookPluginDiagnosis';
import { formatPreRunHookFailure, type PreRunHookResult } from '../../scheduler-host/pre-run-hook';
import { withPreRunHookDiagnosis } from '../../scheduler-host/pre-run-hook-diagnosis';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-hook-plugin-diagnosis-'));
const skillsRoot = path.join(root, 'Application Support', 'agent-skills', 'skills');
fs.mkdirSync(path.join(skillsRoot, '_ns__xd__present--pr', 'scripts'), { recursive: true });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const command = (link: string) =>
  `node '${path.join(skillsRoot, link, 'scripts', 'gate.mjs')}' https://github.com/o/r/pull/1`;
const blocked: PreRunHookResult = {
  status: 'failed', decision: 'block', exitCode: 1, durationMs: 1, stdout: '', stderr: 'MODULE_NOT_FOUND',
  stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
};

describe('schedule check blocked by an unavailable plugin', () => {
  it.each([
    {
      link: 'cindy-github--pr', installed: null, market: { pluginId: 'p1', name: 'GitHub' },
      expected: { ghostId: 'cindy-github', pluginId: 'p1', name: 'GitHub' },
      message: 'plugin "GitHub" (cindy-github) is not installed',
    },
    {
      link: 'cindy-github--pr', installed: { name: 'GitHub', enabled: false }, market: null,
      expected: { ghostId: 'cindy-github', name: 'GitHub', installed: true },
      message: 'plugin "GitHub" (cindy-github) is not enabled',
    },
  ])('names the plugin: $message', async ({ link, installed, market, expected, message }) => {
    const diagnose = (cmd: string) => diagnoseScheduleHookPlugin(cmd, {
      skillsRoot,
      findInstalled: () => installed,
      lookupMarket: async () => market,
    });
    const hook = await withPreRunHookDiagnosis(blocked, command(link), diagnose);
    expect(hook.missingPlugin).toEqual(expected);
    expect(formatPreRunHookFailure(hook)).toContain(message);
  });

  it('keeps the original error for an enabled plugin and skips diagnosis for aborted checks', async () => {
    let lookups = 0;
    const deps = {
      skillsRoot,
      findInstalled: () => ({ name: 'GitHub', enabled: true }),
      lookupMarket: async () => { lookups += 1; return null; },
    };
    expect(await diagnoseScheduleHookPlugin(command('cindy-github--pr'), deps)).toBeUndefined();
    const aborted = { ...blocked, status: 'aborted' as const, aborted: true };
    const diagnose = async () => { lookups += 1; return { ghostId: 'cindy-github' }; };
    expect(await withPreRunHookDiagnosis(aborted, command('cindy-github--pr'), diagnose)).toBe(aborted);
    expect(lookups).toBe(0);
  });

  it('leaves failures alone when the plugin skill is present or the script is unrelated', async () => {
    const deps = { skillsRoot, findInstalled: () => null, lookupMarket: async () => null };
    expect(await diagnoseScheduleHookPlugin(command('_ns__xd__present--pr'), deps)).toBeUndefined();
    expect(await diagnoseScheduleHookPlugin('node /elsewhere/check.mjs', deps)).toBeUndefined();
    expect(formatPreRunHookFailure({
      ...blocked,
      stderr: '\n[gate] snapshot failed; stderr=[gh] binary not found on PATH.\n  at main\n',
    })).toBe('pre-run hook failed with exit code 1: [gate] snapshot failed; stderr=[gh] binary not found on PATH.');
    expect(formatPreRunHookFailure({ ...blocked, stderr: ' \n' })).toBe('pre-run hook failed with exit code 1');
  });
});
