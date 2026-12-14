import fs from 'node:fs';
import path from 'node:path';
import { dialog, type BrowserWindow } from 'electron';

import { isLocalThemeId, LOCAL_THEME_SUFFIX } from '../../shared/local-themes';
import {
  convertObsidianTheme,
  convertVsCodeTheme,
  detectImportSource,
  themeFamilyId,
  UnsupportedThemePaletteError,
} from '../../shared/theme-import';
import type {
  ConvertedTheme,
  ImportedThemeFile,
  ImportedThemeFileInternal,
  LocalThemeImportResult,
  ThemeConversionResult,
} from '../../shared/theme-import/types';
import { createLogger } from '../logger';
import { throwIpcError } from '../utils/ipcValidate';
import { loadLocalThemesSync } from './loader';
import { writeLocalTheme } from './writer';

const log = createLogger('local-themes/importer');

const MAX_THEME_FILE_BYTES = 4 * 1024 * 1024;

const FAMILY_SUFFIX_LIMIT = 99;

function normalizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function usedFamilyKeys(): Set<string> {
  const used = new Set<string>();
  const payload = loadLocalThemesSync();
  if (!payload.success) return used;
  for (const theme of payload.themes) {
    const normalizedId = isLocalThemeId(theme.id)
      ? theme.id.slice(0, -LOCAL_THEME_SUFFIX.length)
      : theme.id;
    used.add(normalizedId);
    const variantMatch = normalizedId.match(/^(.+)-(light|dark)$/);
    if (variantMatch) used.add(variantMatch[1]);
    if (theme.family) {
      used.add(theme.family);
    }
  }
  return used;
}

function pickFamilyId(slug: string, used: Set<string>): string {
  for (let i = 1; i <= FAMILY_SUFFIX_LIMIT; i += 1) {
    const candidate = i === 1 ? slug : `${slug}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${slug}-${Date.now()}`;
}

function readObsidianManifestName(filePath: string): string | null {
  try {
    const manifestPath = path.join(path.dirname(filePath), 'manifest.json');
    const stat = fs.statSync(manifestPath);
    if (!stat.isFile() || stat.size > MAX_THEME_FILE_BYTES) return null;
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const name = (parsed as { name?: unknown }).name;
      if (typeof name === 'string' && name.trim().length > 0) return name.trim();
    }
  } catch {
  }
  return null;
}

function fallbackNameFor(filePath: string, source: 'vscode' | 'obsidian'): string {
  const base = path.basename(filePath, path.extname(filePath));
  if (source === 'obsidian' && /^theme(\.dark|\.light)?$/i.test(base)) {
    const dirName = path.basename(path.dirname(filePath));
    if (dirName && dirName !== '.' && dirName.toLowerCase() !== 'themes') return dirName;
  }
  return base;
}

function convert(filePath: string, content: string): ThemeConversionResult | null {
  const source = detectImportSource(filePath);
  if (source === null) return null;
  if (source === 'vscode') {
    return convertVsCodeTheme(content, fallbackNameFor(filePath, 'vscode'));
  }
  const name = readObsidianManifestName(filePath) ?? fallbackNameFor(filePath, 'obsidian');
  return convertObsidianTheme(content, name);
}

async function rollbackWritten(written: ImportedThemeFileInternal[]): Promise<void> {
  for (const item of written) {
    try {
      await fs.promises.unlink(item.path);
    } catch (error) {
      log.warn(`Failed to roll back '${item.path}': ${normalizeError(error)}`);
    }
  }
}

const MAX_DISPLAY_NAME_LENGTH = 100;

function boundDisplayName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length <= MAX_DISPLAY_NAME_LENGTH) return trimmed;
  return `${trimmed.slice(0, MAX_DISPLAY_NAME_LENGTH).trimEnd()}…`;
}

async function writeConverted(
  themes: ConvertedTheme[],
): Promise<{ written: ImportedThemeFileInternal[]; error?: string }> {
  const pair = themes.length > 1;
  const used = usedFamilyKeys();
  const familyKey = pickFamilyId(themeFamilyId(themes[0].name), used);
  if (pair) {
    used.add(familyKey);
    used.add(`${familyKey}-light`);
    used.add(`${familyKey}-dark`);
  }
  const written: ImportedThemeFileInternal[] = [];
  for (const theme of themes) {
    const baseId = pair ? `${familyKey}-${theme.type}` : familyKey;
    const displayName = boundDisplayName(theme.name);
    const result = await writeLocalTheme({
      baseId,
      theme: {
        id: baseId,
        name: displayName,
        type: theme.type,
        ...(pair ? { family: familyKey } : {}),
        colors: theme.colors,
      },
    });
    if (!result.success) {
      await rollbackWritten(written);
      return { written: [], error: result.error };
    }
    written.push({
      path: result.path,
      id: result.finalId,
      name: displayName,
      type: theme.type,
    });
  }
  return { written };
}

export interface ImportThemeDeps {
  parentWindow?: BrowserWindow | null;
}

export async function importExternalTheme(
  deps: ImportThemeDeps = {},
): Promise<LocalThemeImportResult> {
  try {
    const options: Electron.OpenDialogOptions = {
      properties: ['openFile'],
      filters: [
        { name: 'Theme (*.json, *.jsonc, *.css)', extensions: ['json', 'jsonc', 'css'] },
        { name: 'VSCode (*.json, *.jsonc)', extensions: ['json', 'jsonc'] },
        { name: 'Obsidian (*.css)', extensions: ['css'] },
      ],
    };
    const picked = deps.parentWindow
      ? await dialog.showOpenDialog(deps.parentWindow, options)
      : await dialog.showOpenDialog(options);
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true };
    }
    const filePath = picked.filePaths[0];

    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) {
      throwIpcError('THEME_NOT_A_FILE', 'selected path is not a regular file');
    }
    if (stat.size > MAX_THEME_FILE_BYTES) {
      throwIpcError('THEME_FILE_TOO_LARGE', `file exceeds ${MAX_THEME_FILE_BYTES} bytes`);
    }
    const content = await fs.promises.readFile(filePath, 'utf8');

    const converted = convert(filePath, content);
    if (!converted) {
      throwIpcError('THEME_UNSUPPORTED_FILE', 'file is not a recognized VSCode or Obsidian theme');
    }
    if (converted.themes.length === 0) {
      const hasInclude = converted.report.unresolved.some((u) => u.startsWith('include:'));
      if (hasInclude) {
        throwIpcError('THEME_USES_INCLUDE', 'theme uses include and cannot be fully parsed standalone');
      }
      throwIpcError('THEME_UNSUPPORTED_FILE', 'no usable color palette could be extracted');
    }

    const { written, error } = await writeConverted(converted.themes);
    if (error) {
      log.warn(`Failed to write imported theme: ${error}`);
      throwIpcError('THEME_WRITE_ERROR', 'failed to persist theme file');
    }
    log.info(
      `Imported ${written.length} theme(s) from ${converted.report.source}: `
      + written.map((w) => w.id).join(', '),
    );
    const safeWritten: ImportedThemeFile[] = written.map(({ id, name, type }) => ({ id, name, type }));
    return {
      canceled: false,
      written: safeWritten,
      report: converted.report,
    };
  } catch (error) {
    if (error instanceof Error && 'code' in error) throw error;
    if (error instanceof UnsupportedThemePaletteError) {
      log.warn(`Unsupported theme palette: ${error.message}`);
      throwIpcError(
        'THEME_CONTRAST_UNSUPPORTED',
        'theme colors cannot produce a visible unchecked Switch state',
      );
    }
    const message = normalizeError(error);
    log.warn(`Theme import failed: ${message}`);
    throwIpcError('THEME_IMPORT_INTERNAL', 'unexpected error during theme import');
  }
}
