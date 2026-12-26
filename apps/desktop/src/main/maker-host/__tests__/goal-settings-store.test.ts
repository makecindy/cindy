import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  readGoalSettings,
  readGoalSettingsState,
  resetGoalSettings,
  writeGoalSettings,
} from '../goal-settings-store.js';
import { configureUserDataDir } from '../../userDataPath.js';

const paths = vi.hoisted(() => ({ profile: '', isolated: '' }));
vi.mock('electron', () => ({ app: { getPath: () => paths.isolated } }));

function writeExternalFile(dir: string, payload: Record<string, unknown>): void {
  const target = path.join(dir, 'goal-settings.json');
  const tmp = `${target}.external.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
  fs.renameSync(tmp, target);
}

describe('goal-settings-store cross-process freshness', () => {
  beforeEach(() => {
    paths.profile = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-settings-profile-'));
    paths.isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-settings-electron-'));
    configureUserDataDir(paths.profile);
    resetGoalSettings();
  });

  afterEach(() => {
    for (const dir of [paths.profile, paths.isolated]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reloads updated values from disk in readGoalSettings and readGoalSettingsState after another process writes the file', () => {
    expect(readGoalSettings()).toEqual({ maxTurns: null, budgetTokens: null, noProgressLimit: 3 });
    expect(readGoalSettingsState().isCustomized).toBe(false);

    writeExternalFile(paths.profile, { maxTurns: 40 });
    expect(readGoalSettings()).toEqual({ maxTurns: 40, budgetTokens: null, noProgressLimit: 3 });

    writeExternalFile(paths.profile, { maxTurns: 40, budgetTokens: 250000 });
    const state = readGoalSettingsState();
    expect(state.value).toEqual({ maxTurns: 40, budgetTokens: 250000, noProgressLimit: 3 });
    expect(state.isCustomized).toBe(true);
    expect(state.customizedKeys).toEqual(['maxTurns', 'budgetTokens']);
  });

  it('preserves externally written fields when writeGoalSettings saves another field without a prior read', () => {
    writeGoalSettings({ maxTurns: 12 });
    expect(readGoalSettings()).toEqual({ maxTurns: 12, budgetTokens: null, noProgressLimit: 3 });

    writeExternalFile(paths.profile, { maxTurns: 40, budgetTokens: 250000 });
    writeGoalSettings({ noProgressLimit: 5 });

    const persisted = JSON.parse(fs.readFileSync(path.join(paths.profile, 'goal-settings.json'), 'utf-8'));
    expect(persisted).toEqual({ maxTurns: 40, budgetTokens: 250000, noProgressLimit: 5 });
    expect(readGoalSettings()).toEqual({ maxTurns: 40, budgetTokens: 250000, noProgressLimit: 5 });
  });

  it('returns defaults when another process removes goal-settings.json after it was cached', () => {
    writeGoalSettings({ maxTurns: 25 });
    expect(readGoalSettings().maxTurns).toBe(25);

    fs.unlinkSync(path.join(paths.profile, 'goal-settings.json'));

    expect(readGoalSettings()).toEqual({ maxTurns: null, budgetTokens: null, noProgressLimit: 3 });
    expect(readGoalSettingsState().isCustomized).toBe(false);
  });

  it('keeps a half-written file, refuses to save over it, and reads the right values once it is complete', () => {
    writeGoalSettings({ maxTurns: 12 });
    expect(readGoalSettings().maxTurns).toBe(12);

    const target = path.join(paths.profile, 'goal-settings.json');
    const partial = '{"maxTurns": 40, "budgetTokens": 25';
    fs.writeFileSync(target, partial, 'utf-8');

    expect(readGoalSettings()).toEqual({ maxTurns: null, budgetTokens: null, noProgressLimit: 3 });
    expect(readGoalSettingsState().isCustomized).toBe(false);
    expect(fs.readFileSync(target, 'utf-8')).toBe(partial);
    expect(() => writeGoalSettings({ noProgressLimit: 5 })).toThrow(/unreadable/);
    expect(fs.readFileSync(target, 'utf-8')).toBe(partial);

    writeExternalFile(paths.profile, { maxTurns: 40, budgetTokens: 250000 });
    expect(readGoalSettings()).toEqual({ maxTurns: 40, budgetTokens: 250000, noProgressLimit: 3 });
    writeGoalSettings({ noProgressLimit: 5 });
    expect(JSON.parse(fs.readFileSync(target, 'utf-8'))).toEqual({ maxTurns: 40, budgetTokens: 250000, noProgressLimit: 5 });
  });

  it('restores defaults over a damaged file only on an explicit reset', () => {
    const target = path.join(paths.profile, 'goal-settings.json');
    fs.writeFileSync(target, '{"maxTurns":', 'utf-8');
    expect(() => writeGoalSettings({ maxTurns: 7 })).toThrow(/unreadable/);

    resetGoalSettings();
    expect(fs.existsSync(target)).toBe(false);
    writeGoalSettings({ maxTurns: 7 });
    expect(readGoalSettings().maxTurns).toBe(7);
  });
});
