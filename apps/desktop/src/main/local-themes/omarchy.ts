import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { LocalThemeWire } from '../../shared/local-themes';
import { convertVsCodeTheme } from '../../shared/theme-import';
import { watchPath, type PathWatcher } from '../pathWatch';

export const OMARCHY_THEME_FILE = 'vscode-theme.json';

let lastGoodTheme: LocalThemeWire | null = null;

export function getOmarchyStateDir(): string {
  return path.join(os.homedir(), '.local', 'state', 'omarchy', 'current');
}

export function readOmarchyTheme(): LocalThemeWire | null {
  const dir = getOmarchyStateDir();
  if (!fs.statSync(path.join(dir, 'theme.name'), { throwIfNoEntry: false })) return null;
  const raw = fs.readFileSync(path.join(dir, 'theme', OMARCHY_THEME_FILE), 'utf8');
  const theme = convertVsCodeTheme(raw, 'Omarchy')?.themes[0];
  if (!theme) throw new Error(`${OMARCHY_THEME_FILE} is not a VS Code color theme`);
  lastGoodTheme = { id: 'omarchy', name: 'Omarchy', type: theme.type, colors: theme.colors };
  return lastGoodTheme;
}

export function lastGoodOmarchyTheme(): LocalThemeWire | null {
  return lastGoodTheme;
}

export function resetOmarchyThemeForTest(): void {
  lastGoodTheme = null;
}

export function watchOmarchyTheme(onSwitch: () => void): PathWatcher | null {
  const dir = getOmarchyStateDir();
  if (!fs.statSync(dir, { throwIfNoEntry: false })) return null;
  return watchPath(dir, {}, (_event, filename) => {
    if (filename === null || filename === 'theme.name') onSwitch();
  });
}
