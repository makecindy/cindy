import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertLocalScheduleHook, grantLocalScheduleHook, prepareProjectHook } from '../projectHookAuthorizationCore.js';
import { ProjectAutomationLoader } from '../project-automation-loader.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../shared/projectAutomationPaths.js';

function fixture() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-hook-')));
  const root = path.join(home, 'project');
  const stateDirectory = path.join(home, 'state');
  fs.mkdirSync(root);
  fs.mkdirSync(stateDirectory);
  const authority = { owner: 'owner-a', device: 'this-device', root, rootIdentity: 'physical-a', action: 'schedule-a',
    stateDirectory, managedScriptRoot: root, assertCurrent() {} };
  const config = { id: 'daily', name: 'Daily', cronExpr: '0 9 * * *', prompt: 'Check', preRunHook: { command: 'node check.mjs' } };
  fs.writeFileSync(path.join(root, 'check.mjs'), 'void 0');
  return { root, home, authority, config, clean: () => fs.rmSync(home, { force: true, recursive: true }) };
}

it('requires the original local owner, device, action, physical root and exact managed script bytes at dispatch', () => {
  const f = fixture();
  try {
    const { authority, config: { preRunHook: hook } } = f;
    const grant = grantLocalScheduleHook(authority, hook);
    let available = true;
    const current = prepareProjectHook({ source: 'new', authority, hook, grant, plan: f.config, executionFence: () => () => { if (!available) throw new Error('executor changed'); } });
    expect(current.kind).toBe('authorized');
    if (current.kind !== 'authorized') throw new Error('missing authorization');
    current.beforeDispatch();
    available = false;
    expect(current.beforeDispatch).toThrow('executor changed');
    available = true;
    expect(() => assertLocalScheduleHook(authority, grant, { ...hook, timeoutMs: 42 })).toThrow();

    for (const key of ['owner', 'device', 'action', 'rootIdentity'] as const)
      expect(() => assertLocalScheduleHook({ ...authority, [key]: 'other' }, grant, hook)).toThrow();
    fs.writeFileSync(path.join(f.root, 'check.mjs'), 'void 1');
    expect(current.beforeDispatch).toThrow();
  } finally { f.clean(); }
});

it('leaves a pre-existing trusted import alone and keeps a new draft outside the old Desktop loader', async () => {
  const f = fixture();
  try {
    const { config, authority } = f;
    const file = path.join(f.root, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = JSON.stringify({ version: 1, schedules: [config] });
    fs.writeFileSync(file, original);
    const create = vi.fn();
    const old = new ProjectAutomationLoader({
      scheduler: { create } as never, storage: { list: async () => [] } as never,
      getDb: () => ({ select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) }) as never,
      logger: {}, getTeammateProjectState: async () => 'active',
    });
    const input = { authority, hook: config.preRunHook, plan: config, executionFence: () => null };
    const before = fs.statSync(file, { bigint: true });
    expect(prepareProjectHook({ ...input, source: 'shared' })).toEqual({ kind: 'unavailable' });
    expect(fs.statSync(file, { bigint: true }).ctimeNs).toBe(before.ctimeNs);
    expect(fs.readFileSync(file, 'utf8')).toEqual(original);
    expect(fs.readdirSync(authority.stateDirectory)).toEqual([]);
    fs.unlinkSync(file);
    const grant = grantLocalScheduleHook(authority, config.preRunHook);
    const draft = prepareProjectHook({ ...input, source: 'new', grant });
    expect(draft.kind).toBe('draft');
    fs.unlinkSync(path.join(authority.stateDirectory, 'schedule-hook-authority', grant));
    expect(await old.reconcile(f.root)).toMatchObject({ inserted: 0, skipped: 'no-file' });
    expect(create).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
  } finally { f.clean(); }
});
